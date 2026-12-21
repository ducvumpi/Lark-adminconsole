import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { after } from "next/server";
import { BOT_HELP, decodeLarkEvent, formatBaseRecords, larkErrorCodes, normalizeBotText, parseBaseCommand } from "@/app/lib/lark-bot";
import { LarkBaseClient } from "@/app/lib/lark-client";
import { getBotConfig } from "@/app/lib/lark-bot-config";
import { createBotTableAccess, formatBotTables } from "@/app/lib/lark-bot-tables";
import { BaseQueryError } from "@/app/lib/lark-ai-query";
import { answerWithOpenAI } from "@/app/lib/lark-openai";
import { answerWithOpenRouter } from "@/app/lib/lark-openrouter";
import { attachVatFileForApprovalTask, checkVatApprovalTaskReadiness, syncApprovalRequestToBase } from "@/app/lib/lark-vat-approval";

export const runtime = "nodejs";
export const maxDuration = 60;
const APPROVAL_CALLBACK_BUDGET_MS = 2900;
const VAT_RETRY_HEADER = "x-lark-vat-retry-signature";
const VAT_RETRY_INTERVAL_MS = 10000;
const VAT_RETRY_LIMIT = 30;

type VatRetryPayload = {
  kind: "vat-approval-readiness";
  event: Parameters<typeof checkVatApprovalTaskReadiness>[0];
  eventId: string;
  attempt: number;
};

function vatRetrySignature(token: string, body: string): string {
  return createHmac("sha256", token).update(body).digest("hex");
}

function scheduleVatRetry(url: string, token: string, payload: VatRetryPayload) {
  after(async () => {
    await new Promise(resolve => setTimeout(resolve, VAT_RETRY_INTERVAL_MS));
    const body = JSON.stringify(payload);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", [VAT_RETRY_HEADER]: vatRetrySignature(token, body) },
        body,
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) console.error("Lark approval VAT: scheduled readiness retry failed", { status: response.status, attempt: payload.attempt });
    } catch (error) {
      console.error("Lark approval VAT: could not schedule readiness retry", {
        reason: error instanceof Error ? error.message : "unknown",
        attempt: payload.attempt,
      });
    }
  });
}

// Best-effort local deduplication. Lark also deduplicates replies using uuid.
const seen = new Map<string, number>();
const seenApprovalEvents = new Map<string, number>();

export async function POST(request: Request) {
  const token = process.env.LARK_VERIFICATION_TOKEN?.trim();
  if (!token) {
    console.error("Lark bot: not configured", { reason: "verification_token_missing" });
    return Response.json({ error: "Bot not configured" }, { status: 503 });
  }
  const internalRetrySignature = request.headers.get(VAT_RETRY_HEADER);
  if (internalRetrySignature) {
    const body = await request.text();
    const expectedSignature = vatRetrySignature(token, body);
    const supplied = Buffer.from(internalRetrySignature, "utf8");
    const expected = Buffer.from(expectedSignature, "utf8");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return Response.json({ error: "Invalid internal retry signature" }, { status: 401 });
    }
    let retry: VatRetryPayload;
    try {
      retry = JSON.parse(body) as VatRetryPayload;
    } catch {
      return Response.json({ error: "Invalid internal retry payload" }, { status: 400 });
    }
    if (retry.kind !== "vat-approval-readiness" || !retry.event || !Number.isInteger(retry.attempt) || retry.attempt < 1) {
      return Response.json({ error: "Invalid internal retry payload" }, { status: 400 });
    }
    try {
      const readiness = await checkVatApprovalTaskReadiness(retry.event);
      if (readiness.status === "ignored") return Response.json({ status: "ignored" });
      if (readiness.status === "ready") {
        const result = await attachVatFileForApprovalTask(retry.event);
        if (retry.eventId) seenApprovalEvents.set(retry.eventId, Date.now() + 3600000);
        console.info("Lark approval VAT: processed after Base sync", { result, attempts: retry.attempt, eventId: retry.eventId || undefined });
        return Response.json({ status: result });
      }
      if (retry.attempt < VAT_RETRY_LIMIT) {
        scheduleVatRetry(request.url, token, { ...retry, attempt: retry.attempt + 1 });
      } else {
        console.info("Lark approval VAT: stopped readiness retries after limit", { attempt: retry.attempt, eventId: retry.eventId || undefined });
      }
      return Response.json({ status: "waiting", reason: readiness.reason });
    } catch (error) {
      console.error("Lark approval VAT: scheduled readiness check failed", {
        ...larkErrorCodes(error),
        reason: error instanceof Error ? error.message : "unknown",
        attempt: retry.attempt,
        eventId: retry.eventId || undefined,
      });
      if (retry.attempt < VAT_RETRY_LIMIT) {
        scheduleVatRetry(request.url, token, { ...retry, attempt: retry.attempt + 1 });
      }
      return Response.json({ status: "retry-scheduled" });
    }
  }
  let payload;
  try {
    payload = decodeLarkEvent(await request.text(), request.headers, token, process.env.LARK_ENCRYPT_KEY?.trim());
  } catch (error) {
    const authReason = error instanceof Error ? error.message : "unknown_auth_error";
    console.warn("Lark bot: rejected", { reason: "invalid_event_auth", authReason });
    return Response.json({ error: "Invalid Lark event" }, { status: 401 });
  }
  if (payload.type === "url_verification" && typeof payload.challenge === "string") {
    console.info("Lark bot: URL verified");
    return Response.json({ challenge: payload.challenge });
  }
  // Approval task events use Lark's legacy event_callback envelope:
  // { type: "event_callback", event: { type: "approval_task", ... }, uuid, token }.
  // Other events use the v2 header.event_type envelope.
  const eventType = payload.header?.event_type ?? payload.event?.type;
  const isApprovalInstanceEvent = ["approval.instance.status_changed_v4", "approval_instance"].includes(eventType);
  const isApprovalTaskEvent = ["approval.task.status_changed_v4", "approval.task", "approval_task"].includes(eventType);
  if (eventType !== "im.message.receive_v1" && !isApprovalTaskEvent && !isApprovalInstanceEvent) {
    console.info("Lark bot: ignored", { reason: "unsupported_event_type", eventType });
    return Response.json({});
  }
  const botConfig = getBotConfig();
  if (!botConfig.appId || !botConfig.appSecret) {
    console.error("Lark bot: not configured", { reason: "bot_credentials_missing" });
    return Response.json({ error: "Bot credentials not configured" }, { status: 503 });
  }
  // Bot identity is pinned to server credentials, independent of import settings.
  const receivedAppId = payload.header?.app_id ?? payload.event?.app_id;
  if (receivedAppId !== botConfig.appId) {
    console.warn("Lark bot: ignored", { reason: "app_id_mismatch", receivedAppId, configuredAppId: botConfig.appId });
    return Response.json({});
  }
  if (isApprovalInstanceEvent) {
    const event = payload.event ?? {};
    const approvalEventId = typeof payload.header?.event_id === "string"
      ? payload.header.event_id
      : typeof payload.uuid === "string"
        ? payload.uuid
        : "";
    if (approvalEventId) {
      for (const [key, expiry] of seenApprovalEvents) if (expiry < Date.now()) seenApprovalEvents.delete(key);
      if (seenApprovalEvents.has(approvalEventId)) return Response.json({});
      seenApprovalEvents.set(approvalEventId, Date.now() + 3600000);
    }
    after(async () => {
      try {
        const result = await syncApprovalRequestToBase(event);
        console.info("Lark approval request: synced to Base", { result, eventId: approvalEventId || undefined });
      } catch (error) {
        console.error("Lark approval request: Base sync failed", {
          ...larkErrorCodes(error),
          reason: error instanceof Error ? error.message : "unknown",
          eventId: approvalEventId || undefined,
        });
        if (approvalEventId) seenApprovalEvents.delete(approvalEventId);
      }
    });
    return Response.json({});
  }
  if (isApprovalTaskEvent) {
    const approvalEventId = typeof payload.header?.event_id === "string"
      ? payload.header.event_id
      : typeof payload.uuid === "string"
        ? payload.uuid
        : "";
    if (approvalEventId) {
      for (const [key, expiry] of seenApprovalEvents) if (expiry < Date.now()) seenApprovalEvents.delete(key);
      if (seenApprovalEvents.has(approvalEventId)) return Response.json({});
    }
    const retryVatTask = () => scheduleVatRetry(request.url, token, {
      kind: "vat-approval-readiness",
      event: payload.event ?? {},
      eventId: approvalEventId,
      attempt: 1,
    });
    let readiness;
    const readinessStartedAt = Date.now();
    try {
      readiness = await checkVatApprovalTaskReadiness(payload.event ?? {});
    } catch (error) {
      console.error("Lark approval VAT: readiness check failed; requesting event retry", {
        ...larkErrorCodes(error),
        reason: error instanceof Error ? error.message : "unknown",
        eventId: approvalEventId || undefined,
      });
      retryVatTask();
      return Response.json({ error: "Approval VAT source data is not ready." }, { status: 503 });
    }
    const readinessDurationMs = Date.now() - readinessStartedAt;
    if (readinessDurationMs > APPROVAL_CALLBACK_BUDGET_MS) {
      console.info("Lark approval VAT: readiness check exceeded callback budget; checking again after response", {
        readinessDurationMs,
        eventId: approvalEventId || undefined,
      });
    }
    if (readiness.status === "ignored") return Response.json({});
    if (readiness.status === "waiting") {
      console.info("Lark approval VAT: waiting for sync; requesting event retry", {
        reason: readiness.reason,
        availableFields: readiness.availableFields,
        eventId: approvalEventId || undefined,
      });
      retryVatTask();
      return Response.json({ error: "Approval VAT source data is not ready." }, { status: 503 });
    }
    if (approvalEventId) seenApprovalEvents.set(approvalEventId, Date.now() + 3600000);
    after(async () => {
      try {
        const result = await attachVatFileForApprovalTask(payload.event ?? {});
        console.info("Lark approval VAT: processed", { result, eventId: approvalEventId || undefined });
      } catch (error) {
        console.error("Lark approval VAT: failed", { ...larkErrorCodes(error), reason: error instanceof Error ? error.message : "unknown" });
        if (approvalEventId) seenApprovalEvents.delete(approvalEventId);
      }
    });
    return Response.json({});
  }
  const { message, sender } = payload.event ?? {};
  const metadata = { messageId: message?.message_id, senderOpenId: sender?.sender_id?.open_id };
  const ignore = (reason: string) => {
    console.warn("Lark bot: ignored", { reason, ...metadata });
    return Response.json({});
  };
  const allowed = (process.env.LARK_BOT_ALLOWED_OPEN_IDS || "").split(",").map(id => id.trim()).filter(Boolean);
  if (sender?.sender_type !== "user") return ignore("sender_not_user");
  if (!allowed.length) return ignore("allowed_users_not_configured");
  if (!allowed.includes(sender?.sender_id?.open_id)) return ignore("sender_not_allowed");
  if (message?.chat_type !== "p2p") return ignore("not_private_chat");
  if (message?.message_type !== "text") return ignore("unsupported_message_type");
  if (typeof message?.message_id !== "string") return ignore("missing_message_id");
  let text: string;
  try {
    text = JSON.parse(message.content).text;
    if (typeof text !== "string") throw new Error("Invalid text");
    text = normalizeBotText(text, message.mentions);
  } catch {
    return ignore("invalid_text_content");
  }
  const id = message.message_id;
  for (const [key, expiry] of seen) if (expiry < Date.now()) seen.delete(key);
  if (seen.has(id)) return ignore("duplicate_message");
  seen.set(id, Date.now() + 3600000);
  console.info("Lark bot: accepted", metadata);
  after(async () => {
    const client = new LarkBaseClient({ config: botConfig, signal: AbortSignal.timeout(55000) });
    const tables = createBotTableAccess(botConfig, text, AbortSignal.timeout(40000));
    let reply = BOT_HELP;
    let mayHaveWritten = false;
    try {
      const command = parseBaseCommand(text);
      const namedTable = text.match(/^\/?base\s+([^=\r\n]+)$/i)?.[1]?.trim();
      if (/^\/?tables$/i.test(text)) {
        reply = formatBotTables(await tables.listTables());
      } else if (command || namedTable) {
        const opened = await tables.openTable({ table: namedTable || "" });
        const reader = opened.client;
        let filter: string | undefined;
        if (command?.field) {
          const field = opened.fields.find(field => field.field_name === command.field);
          if (!field || ![1, 3].includes(field.type)) {
            reply = "Không tìm thấy cột văn bản/lựa chọn đơn phù hợp. Kiểm tra tên cột trong Base.";
          } else {
            filter = `CurrentValue.[${field.field_name}]=${JSON.stringify(command.value)}`;
          }
        }
        if (!command?.field || filter) {
          const result = await reader.listRecords({ pageSize: 10, filter });
          reply = `Bảng ${opened.table.name}\n` + formatBaseRecords(result.items, result.hasMore);
        }
      } else {
        const useOpenRouter = process.env.LARK_AI_PROVIDER === "openrouter" || Boolean(process.env.OPENROUTER_API_KEY?.trim());
        const writers = (process.env.LARK_BOT_WRITE_OPEN_IDS || "").split(",").map(id => id.trim()).filter(Boolean);
        mayHaveWritten = useOpenRouter && writers.includes(sender.sender_id.open_id);
        if (useOpenRouter) {
          reply = await answerWithOpenRouter(text, { canWrite: mayHaveWritten, tables });
        } else {
          // Legacy OpenAI still receives an explicitly resolved bot client; never
          // allow its default client to read the import UI configuration.
          const opened = await tables.openTable({ table: "" });
          reply = await answerWithOpenAI(text, { client: opened.client });
        }
      }
    } catch (error) {
      console.error("Lark bot: lookup failed", { messageId: id, ...larkErrorCodes(error) });
      reply = error instanceof BaseQueryError ? error.message : "Chưa đọc được Base. Kiểm tra cấu hình riêng của bot, link Base và quyền ứng dụng Lark; không cần đổi bảng import.";
    }
    try {
      await client.replyText(id, reply, createHash("sha256").update(id).digest("hex").slice(0, 40));
      console.info("Lark bot: replied", { messageId: id });
    } catch (error) {
      // A lost reply must not replay a potentially successful mutation.
      if (!mayHaveWritten) seen.delete(id);
      console.error("Lark bot: failed to send reply", { messageId: id, ...larkErrorCodes(error) });
    }
  });
  return Response.json({});
}
