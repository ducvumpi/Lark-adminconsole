import { LarkBaseClient, type ApprovalAttachment } from "@/app/lib/lark-client";
import { getBotConfig } from "@/app/lib/lark-bot-config";

const DEFAULT_APPROVAL_CODE = "B7AB0E71-6E4D-4DF8-A9A2-1207A9068881";
const DEFAULT_BASE_URL = "https://dsg5jw3iwn98.sg.larksuite.com/base/KlNib1aTDaVGsOs7q2xltAojguf?table=tblgjUMxlHPVAqzc";

type ApprovalTaskEvent = {
  approval_code?: unknown;
  instance_code?: unknown;
  task_id?: unknown;
  status?: unknown;
  event_id?: unknown;
  object?: ApprovalTaskEvent;
};

function text(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value).trim();
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join(", ");
  if (value && typeof value === "object") {
    const item = value as Record<string, unknown>;
    return text(item.value ?? item.text ?? item.name ?? item.title);
  }
  return "";
}

function formField(form: string, fieldName: string): string {
  let values: unknown;
  try { values = JSON.parse(form); } catch { return ""; }
  const target = fieldName.normalize("NFC").trim().toLocaleLowerCase("vi");
  const visit = (value: unknown): string => {
    if (Array.isArray(value)) {
      for (const child of value) {
        const found = visit(child);
        if (found) return found;
      }
      return "";
    }
    if (!value || typeof value !== "object") return "";
    const item = value as Record<string, unknown>;
    const name = text(item.name ?? item.label ?? item.title ?? item.field_name)
      .normalize("NFC").trim().toLocaleLowerCase("vi");
    if (name === target) return text(item.value ?? item.text ?? item.option);
    for (const child of Object.values(item)) {
      const found = visit(child);
      if (found) return found;
    }
    return "";
  };
  return visit(values);
}

function attachments(value: unknown): ApprovalAttachment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): ApprovalAttachment[] => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    const url = typeof item.url === "string" ? item.url : typeof item.download_url === "string" ? item.download_url : "";
    const title = text(item.name ?? item.title) || "File xuất VAT";
    const size = Number(item.size ?? item.file_size ?? 0);
    if (!/^https:\/\//i.test(url)) return [];
    const image = /\.(png|jpe?g|gif|webp)$/i.test(title);
    return [{ url, title, fileSize: Number.isFinite(size) ? size : 0, type: image ? "image" : "file" }];
  });
}

export async function attachVatFileForApprovalTask(rawEvent: ApprovalTaskEvent): Promise<"attached" | "ignored"> {
  const event = rawEvent.object && typeof rawEvent.object === "object" ? rawEvent.object : rawEvent;
  const approvalCode = (process.env.LARK_VAT_APPROVAL_CODE || DEFAULT_APPROVAL_CODE).trim();
  const instanceCode = typeof event.instance_code === "string" ? event.instance_code : "";
  const taskId = typeof event.task_id === "string" ? event.task_id : "";
  if (event.approval_code !== approvalCode || !instanceCode || !taskId || event.status !== "PENDING") return "ignored";

  const baseToken = (process.env.LARK_VAT_BASE_APP_TOKEN || "KlNib1aTDaVGsOs7q2xltAojguf").trim();
  const tableId = (process.env.LARK_VAT_TABLE_ID || "tblgjUMxlHPVAqzc").trim();
  const requestField = (process.env.LARK_VAT_REQUEST_FIELD || "request no.").trim();
  const fileField = (process.env.LARK_VAT_FILE_FIELD || "file xuất VAT").trim();
  const nodeName = (process.env.LARK_VAT_NODE_NAME || "Hệ thống xuất file").trim();
  const baseUrl = (process.env.LARK_VAT_BASE_URL || DEFAULT_BASE_URL).trim();
  const botConfig = getBotConfig();
  const client = new LarkBaseClient({
    config: { ...botConfig, baseAppToken: baseToken, tableId },
    signal: AbortSignal.timeout(45000),
  });

  const instance = await client.getApprovalInstance(instanceCode);
  const task = instance.task_list?.find(item => (item.id ?? item.task_id) === taskId);
  if (!task || task.node_name !== nodeName || task.status !== "PENDING") return "ignored";
  if (!task.user_id) throw new Error("Approval task chưa trả về user_id của tài khoản A2.");

  const requestNo = formField(instance.form, process.env.LARK_VAT_APPROVAL_REQUEST_FIELD || "Request No.");
  if (!requestNo) throw new Error("Phiếu Approval không có giá trị Request No.");
  const result = await client.searchRecords({
    conditions: [{ field_name: requestField, operator: "is", value: [requestNo] }],
    pageSize: 5,
    fieldNames: [requestField, fileField],
  });
  if (result.items.length !== 1) {
    throw new Error(result.items.length ? `Có nhiều hơn một dòng Base khớp request no. ${requestNo}.` : `Không tìm thấy request no. ${requestNo} trong Base.`);
  }
  const files = attachments(result.items[0].fields[fileField]);
  if (!files.length) throw new Error(`Bản ghi request no. ${requestNo} chưa có file HTTPS trong cột ${fileField}.`);

  const marker = `[VAT Base] request no. ${requestNo}`;
  const comments = await client.listApprovalComments(instanceCode, task.user_id);
  if (comments.some(content => content.includes(marker))) return "ignored";
  const recordUrl = new URL(baseUrl);
  recordUrl.searchParams.set("record", result.items[0].record_id);
  await client.createApprovalComment(instanceCode, task.user_id, `${marker}\nFile VAT lấy từ Base: ${recordUrl.toString()}`, files);
  return "attached";
}
