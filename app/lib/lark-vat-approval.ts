import { LarkBaseClient, type ApprovalAttachment } from "@/app/lib/lark-client";
import { getBotConfig } from "@/app/lib/lark-bot-config";

const DEFAULT_APPROVAL_CODE = "B7AB0E71-6E4D-4DF8-A9A2-1207A9068881";
const VAT_REQUEST_FIELD = "Request No.";
const VAT_FILE_FIELD = "File xuất VAT";
const READINESS_API_TIMEOUT_MS = 2800;
let readinessClient: LarkBaseClient | undefined;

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

function fieldKey(value: unknown): string {
  return text(value)
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLocaleLowerCase("vi")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function fieldValue(fields: Record<string, unknown>, fieldName: string): unknown {
  if (Object.hasOwn(fields, fieldName)) return fields[fieldName];
  return Object.entries(fields).find(([name]) => fieldKey(name) === fieldKey(fieldName))?.[1];
}

function formField(form: string, fieldName: string): string {
  let values: unknown;
  try { values = JSON.parse(form); } catch { return ""; }
  const target = fieldKey(fieldName);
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
    const name = fieldKey(item.name ?? item.label ?? item.title ?? item.field_name ?? item.fieldName);
    if (name === target) {
      return text(item.value ?? item.text ?? item.option ?? item.current_value ?? item.currentValue);
    }
    for (const child of Object.values(item)) {
      const found = visit(child);
      if (found) return found;
    }
    return "";
  };
  return visit(values);
}

function approvalRequestNoCandidates(form: string, serialNumber: string): string[] {
  const configuredField = (process.env.LARK_VAT_APPROVAL_REQUEST_FIELD || "Request No.").trim();
  return [...new Set([
    formField(form, configuredField),
    serialNumber.trim(),
    formField(form, "Key"),
  ].filter(Boolean))];
}

function formFieldNames(form: string): string[] {
  let values: unknown;
  try { values = JSON.parse(form); } catch { return []; }
  const names = new Set<string>();
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") return;
    const item = value as Record<string, unknown>;
    const name = text(item.name ?? item.label ?? item.title ?? item.field_name ?? item.fieldName);
    if (name) names.add(name);
    Object.values(item).forEach(visit);
  };
  visit(values);
  return [...names];
}

function approvalFormEntries(form: string): Array<{ name: string; value: unknown }> {
  let values: unknown;
  try { values = JSON.parse(form); } catch { return []; }
  const entries: Array<{ name: string; value: unknown }> = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") return;
    const item = value as Record<string, unknown>;
    const name = text(item.name ?? item.label ?? item.title ?? item.field_name ?? item.fieldName);
    if (name && Object.hasOwn(item, "value")) {
      entries.push({ name, value: item.value });
      return;
    }
    Object.values(item).forEach(visit);
  };
  visit(values);
  return entries;
}

function approvalValueForBase(value: unknown, fieldType: number): unknown {
  if (value === null || value === undefined || value === "") return undefined;
  if (fieldType === 1 || fieldType === 3 || fieldType === 13) return text(value);
  if (fieldType === 2) {
    const number = typeof value === "number" ? value : Number(text(value));
    return Number.isFinite(number) ? number : undefined;
  }
  if (fieldType === 4) {
    const values = Array.isArray(value) ? value.map(text).filter(Boolean) : [text(value)].filter(Boolean);
    return values.length ? values : undefined;
  }
  if (fieldType === 5) {
    const timestamp = typeof value === "number" ? value : Number(text(value));
    if (Number.isFinite(timestamp) && timestamp > 0) return timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp;
    return value;
  }
  if (fieldType === 7) {
    if (typeof value === "boolean") return value;
    const normalized = text(value).toLocaleLowerCase("en");
    if (["true", "yes", "1"].includes(normalized)) return true;
    if (["false", "no", "0"].includes(normalized)) return false;
  }
  return undefined;
}

function approvalStatusForBase(status: unknown): string {
  switch (status) {
    case "PENDING": return "Under Review";
    case "APPROVED": return "Approved";
    case "REJECTED": return "Rejected";
    case "CANCELED": return "Canceled";
    case "DELETED": return "Deleted";
    case "REVERTED": return "Recalled";
    case "OVERTIME_CLOSE": return "Terminated";
    default: return "";
  }
}

function attachments(value: unknown): ApprovalAttachment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): ApprovalAttachment[] => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    const url = typeof item.url === "string" ? item.url : typeof item.download_url === "string" ? item.download_url : "";
    const fileToken = typeof item.file_token === "string" ? item.file_token : typeof item.token === "string" ? item.token : undefined;
    const title = text(item.name ?? item.title) || "File xuất VAT";
    const size = Number(item.size ?? item.file_size ?? 0);
    if (!fileToken && !/^https:\/\//i.test(url)) return [];
    const image = /\.(png|jpe?g|gif|webp)$/i.test(title);
    return [{ url, fileToken, title, fileSize: Number.isFinite(size) ? size : 0, type: image ? "image" : "file" }];
  });
}

async function findVatBaseMatch(
  client: LarkBaseClient,
  requestNos: string[],
  requestField: string,
  fileField: string,
): Promise<{ requestNo: string; recordId: string; files: ApprovalAttachment[] } | null> {
  let match: { requestNo: string; recordId: string; files: ApprovalAttachment[] } | null = null;
  for (const requestNo of requestNos) {
    const result = await client.searchRecords({
      conditions: [{ field_name: requestField, operator: "is", value: [requestNo] }],
      pageSize: 5,
      fieldNames: [requestField, fileField],
    });
    if (result.items.length > 1) throw new Error("Có nhiều hơn một dòng Base khớp mã phiếu Approval.");
    const record = result.items[0];
    if (!record) continue;
    if (match && match.recordId !== record.record_id) {
      throw new Error("Nhiều mã trong phiếu Approval khớp các dòng Base khác nhau.");
    }
    match = { requestNo, recordId: record.record_id, files: attachments(fieldValue(record.fields, fileField)) };
  }
  return match;
}

function approvalAttachmentControl(form: string, fieldName: string): Record<string, unknown> | undefined {
  let values: unknown;
  try { values = JSON.parse(form); } catch { return undefined; }
  const target = fieldKey(fieldName);
  let found: Record<string, unknown> | undefined;
  const visit = (value: unknown) => {
    if (found) return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") return;
    const item = value as Record<string, unknown>;
    const name = fieldKey(item.name ?? item.label ?? item.title ?? item.field_name ?? item.fieldName);
    if (name === target) {
      found = item;
      return;
    }
    Object.values(item).forEach(visit);
  };
  visit(values);
  return found;
}

function approvalAttachmentNames(ext: unknown, count: number): string[] {
  if (Array.isArray(ext)) return ext.map(text);
  if (typeof ext !== "string") return [];
  const quoted = [...ext.matchAll(/'((?:[^']|'')*)'|"([^"]*)"/g)]
    .map((match) => (match[1] ?? match[2] ?? "").replace(/''/g, "'"));
  if (quoted.length) return quoted;
  return ext.split(",").map((name) => name.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean).slice(0, count);
}

function formWithApprovalAttachments(form: string, fieldName: string, fileCodes: string[], definitionForm?: string): string {
  let values: unknown;
  try { values = JSON.parse(form); } catch { throw new Error("Approval form is not valid JSON."); }
  if (!Array.isArray(values)) throw new Error("Approval form is not a control list.");
  const target = fieldKey(fieldName);
  const findControls = (root: unknown): Record<string, unknown>[] => {
    const found: Record<string, unknown>[] = [];
    const visit = (value: unknown) => {
      if (Array.isArray(value)) {
        value.forEach(visit);
        return;
      }
      if (!value || typeof value !== "object") return;
      const item = value as Record<string, unknown>;
      const name = fieldKey(item.name ?? item.label ?? item.title ?? item.field_name ?? item.fieldName);
      if (name === target) {
        found.push(item);
        return;
      }
      Object.values(item).forEach(visit);
    };
    visit(root);
    return found;
  };
  let matches = findControls(values);
  if (matches.length === 0 && definitionForm) {
    let definitionValues: unknown;
    try { definitionValues = JSON.parse(definitionForm); } catch { throw new Error("Approval definition form is not valid JSON."); }
    const definitionMatches = findControls(definitionValues);
    if (definitionMatches.length === 1) {
      values.push(JSON.parse(JSON.stringify(definitionMatches[0])) as Record<string, unknown>);
      matches = findControls(values);
    }
  }
  if (matches.length !== 1) throw new Error(`Expected one Approval attachment field named ${fieldName}, found ${matches.length}.`);

  const field = matches[0] as Record<string, unknown>;
  if (typeof field.id !== "string" || !["attachmentV2", "attachment"].includes(String(field.type))) {
    throw new Error(`Approval field ${fieldName} is not a writable attachment control.`);
  }
  // Approval instance reads return attachment URLs, while approve writes require
  // upload codes. The caller re-uploads existing files and supplies every code.
  field.value = [...new Set(fileCodes)];
  return JSON.stringify(values);
}

export type VatApprovalReadiness =
  | { status: "ignored" }
  | { status: "waiting"; reason: "request_no_missing" | "base_record_missing" | "vat_file_missing"; availableFields?: string[] }
  | { status: "ready" };

export async function syncApprovalRequestToBase(rawEvent: ApprovalTaskEvent): Promise<"created" | "updated" | "ignored"> {
  const event = rawEvent.object && typeof rawEvent.object === "object" ? rawEvent.object : rawEvent;
  const approvalCode = (process.env.LARK_VAT_APPROVAL_CODE || DEFAULT_APPROVAL_CODE).trim();
  const instanceCode = typeof event.instance_code === "string" ? event.instance_code : "";
  if (event.approval_code !== approvalCode || !instanceCode) return "ignored";

  const botConfig = getBotConfig();
  const client = new LarkBaseClient({
    config: {
      ...botConfig,
      baseAppToken: (process.env.LARK_VAT_BASE_APP_TOKEN || "KlNib1aTDaVGsOs7q2xltAojguf").trim(),
      tableId: (process.env.LARK_VAT_TABLE_ID || "tblQFqS1jLuImRa2").trim(),
    },
    signal: AbortSignal.timeout(20000),
  });
  const instance = await client.getApprovalInstance(instanceCode);
  const fields = await client.listFields();
  const byKey = new Map(fields.map((field) => [fieldKey(field.field_name), field]));
  const writableTypes = new Set([1, 2, 3, 4, 5, 7, 13]);
  const recordFields: Record<string, unknown> = {};
  for (const entry of approvalFormEntries(instance.form)) {
    const field = byKey.get(fieldKey(entry.name));
    if (!field || !writableTypes.has(field.type)) continue;
    const value = approvalValueForBase(entry.value, field.type);
    if (value !== undefined) recordFields[field.field_name] = value;
  }

  const requestField = byKey.get(fieldKey("Request No."));
  if (!requestField || requestField.type !== 1) throw new Error("Base table is missing the text field Request No.");
  const requestNo = formField(instance.form, (process.env.LARK_VAT_APPROVAL_REQUEST_FIELD || "Request No.").trim())
    || instance.serial_number?.trim()
    || formField(instance.form, "Key");
  if (!requestNo) throw new Error("Approval request has no Request No. or serial number to use as its Base key.");
  recordFields[requestField.field_name] = requestNo;

  const statusField = byKey.get(fieldKey("Status"));
  const statusValue = approvalStatusForBase(event.status ?? instance.status);
  if (statusField?.type === 3 && statusValue) {
    const options = statusField.property?.options?.map((option) => option.name) ?? [];
    if (!options.length || options.includes(statusValue)) recordFields[statusField.field_name] = statusValue;
  }
  const submittedAtField = byKey.get(fieldKey("Submitted at"));
  const startTime = Number(instance.start_time);
  if (submittedAtField?.type === 5 && Number.isFinite(startTime) && startTime > 0) {
    recordFields[submittedAtField.field_name] = startTime < 1_000_000_000_000 ? startTime * 1000 : startTime;
  }

  const fieldTypeMap = new Map(fields.map((field) => [field.field_name, field.type]));
  const matches = await client.searchRecords({
    conditions: [{ field_name: requestField.field_name, operator: "is", value: [requestNo] }],
    pageSize: 5,
    fieldNames: [requestField.field_name],
  });
  if (matches.items.length > 1) throw new Error(`Base has multiple rows for request no. ${requestNo}.`);
  if (matches.items[0]) {
    await client.updateRecord(matches.items[0].record_id, recordFields, fieldTypeMap);
    return "updated";
  }
  await client.createRecord(recordFields, fieldTypeMap);
  return "created";
}

function getReadinessClient(): LarkBaseClient {
  if (!readinessClient) {
    const botConfig = getBotConfig();
    readinessClient = new LarkBaseClient({
      config: {
        ...botConfig,
        baseAppToken: (process.env.LARK_VAT_BASE_APP_TOKEN || "KlNib1aTDaVGsOs7q2xltAojguf").trim(),
        tableId: (process.env.LARK_VAT_TABLE_ID || "tblQFqS1jLuImRa2").trim(),
      },
      timeoutMs: READINESS_API_TIMEOUT_MS,
    });
  }
  return readinessClient;
}

/** Quick readiness check used by the webhook. "waiting" must remain unacknowledged
 * so Lark redelivers after the Approval-to-Base/AnyCross sync has had time to finish. */
export async function checkVatApprovalTaskReadiness(rawEvent: ApprovalTaskEvent): Promise<VatApprovalReadiness> {
  const event = rawEvent.object && typeof rawEvent.object === "object" ? rawEvent.object : rawEvent;
  const approvalCode = (process.env.LARK_VAT_APPROVAL_CODE || DEFAULT_APPROVAL_CODE).trim();
  const instanceCode = typeof event.instance_code === "string" ? event.instance_code : "";
  const taskId = typeof event.task_id === "string" ? event.task_id : "";
  if (event.approval_code !== approvalCode || !instanceCode || !taskId || event.status !== "PENDING") return { status: "ignored" };

  const client = getReadinessClient();
  const instance = await client.getApprovalInstance(instanceCode);
  const task = instance.task_list?.find(item => (item.id ?? item.task_id) === taskId);
  const nodeName = (process.env.LARK_VAT_NODE_NAME || "Hệ thống xuất file").trim();
  const botUserId = (process.env.LARK_VAT_BOT_USER_ID || "cad21g5a").trim();
  if (!task || task.node_name !== nodeName || task.status !== "PENDING") return { status: "ignored" };
  if (task.user_id !== botUserId) throw new Error("Approval task is not assigned to the configured bot account.");

  const requestNos = approvalRequestNoCandidates(instance.form, instance.serial_number || "");
  if (!requestNos.length) return { status: "waiting", reason: "request_no_missing", availableFields: formFieldNames(instance.form) };

  const match = await findVatBaseMatch(client, requestNos, VAT_REQUEST_FIELD, VAT_FILE_FIELD);
  if (!match) return { status: "waiting", reason: "base_record_missing" };
  if (!match.files.length) return { status: "waiting", reason: "vat_file_missing" };
  return { status: "ready" };
}

export async function attachVatFileForApprovalTask(rawEvent: ApprovalTaskEvent): Promise<"approved" | "ignored"> {
  const event = rawEvent.object && typeof rawEvent.object === "object" ? rawEvent.object : rawEvent;
  const approvalCode = (process.env.LARK_VAT_APPROVAL_CODE || DEFAULT_APPROVAL_CODE).trim();
  const instanceCode = typeof event.instance_code === "string" ? event.instance_code : "";
  const taskId = typeof event.task_id === "string" ? event.task_id : "";
  if (event.approval_code !== approvalCode || !instanceCode || !taskId || event.status !== "PENDING") return "ignored";

  const baseToken = (process.env.LARK_VAT_BASE_APP_TOKEN || "KlNib1aTDaVGsOs7q2xltAojguf").trim();
  const tableId = (process.env.LARK_VAT_TABLE_ID || "tblQFqS1jLuImRa2").trim();
  const nodeName = (process.env.LARK_VAT_NODE_NAME || "Hệ thống xuất file").trim();
  const botUserId = (process.env.LARK_VAT_BOT_USER_ID || "cad21g5a").trim();
  const approvalAttachmentField = (process.env.LARK_VAT_APPROVAL_ATTACHMENT_FIELD || "File đính kèm").trim();
  const botConfig = getBotConfig();
  const client = new LarkBaseClient({
    config: { ...botConfig, baseAppToken: baseToken, tableId },
    signal: AbortSignal.timeout(45000),
  });
  const requestField = VAT_REQUEST_FIELD;
  const fileField = VAT_FILE_FIELD;

  const instance = await client.getApprovalInstance(instanceCode);
  const task = instance.task_list?.find(item => (item.id ?? item.task_id) === taskId);
  if (!task || task.node_name !== nodeName || task.status !== "PENDING") return "ignored";
  if (task.user_id !== botUserId) throw new Error("Approval task is not assigned to the configured bot account.");
  if (!task.user_id) throw new Error("Approval task chưa trả về user_id của tài khoản A2.");

  const requestNos = approvalRequestNoCandidates(instance.form, instance.serial_number || "");
  if (!requestNos.length) throw new Error("Approval instance chưa có mã phiếu để đối chiếu Base.");
  let match = await findVatBaseMatch(client, requestNos, requestField, fileField);
  let files = match?.files ?? [];
  // The webhook readiness check normally confirms both the Base row and VAT file.
  // Keep a short safety window in case AnyCross updates the row between the check and this lookup.
  for (let attempt = 0; !files.length && attempt < 6; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 5000));
    match = await findVatBaseMatch(client, requestNos, requestField, fileField);
    files = match?.files ?? [];
  }
  if (!match || !files.length) throw new Error(`Chưa có file HTTPS trong cột ${fileField} của dòng Base sau khi chờ AnyCross.`);
  const fileBaseField = (await client.listFields()).find(field => fieldKey(field.field_name) === fieldKey(fileField));
  if (!fileBaseField) throw new Error(`Không tìm thấy field ID của cột Base ${fileField}.`);
  const approvalDefinitionForm = await client.getApprovalDefinitionForm(approvalCode);
  const existingAttachmentControl = approvalAttachmentControl(instance.form, approvalAttachmentField);
  const existingAttachmentValues = Array.isArray(existingAttachmentControl?.value)
    ? existingAttachmentControl.value
    : existingAttachmentControl?.value === null || existingAttachmentControl?.value === undefined || existingAttachmentControl.value === ""
      ? []
      : [existingAttachmentControl.value];
  const existingNames = approvalAttachmentNames(existingAttachmentControl?.ext, existingAttachmentValues.length);
  const attachmentCodes: string[] = [];
  for (const [index, entry] of existingAttachmentValues.entries()) {
    const item = entry && typeof entry === "object" ? entry as Record<string, unknown> : undefined;
    const existingCode = typeof entry === "string"
      ? (/^https:\/\//i.test(entry) ? "" : entry)
      : typeof item?.code === "string"
        ? item.code
        : "";
    if (existingCode) {
      attachmentCodes.push(existingCode);
      continue;
    }
    const url = typeof entry === "string"
      ? entry
      : typeof item?.url === "string"
        ? item.url
        : typeof item?.download_url === "string"
          ? item.download_url
          : "";
    const fileToken = typeof item?.file_token === "string"
      ? item.file_token
      : typeof item?.token === "string"
        ? item.token
        : undefined;
    if (!url && !fileToken) {
      throw new Error("Cannot safely preserve an existing Approval attachment; refusing to overwrite the user's file.");
    }
    const title = text(item?.name ?? item?.title) || existingNames[index] || `Approval attachment ${index + 1}`;
    attachmentCodes.push(await client.uploadApprovalFile(title, url, fileToken));
  }

  for (const file of files) {
    const fileCode = await client.uploadApprovalFile(file.title, file.url, file.fileToken, {
      tableId,
      fieldId: fileBaseField.field_id,
      recordId: match.recordId,
    });
    attachmentCodes.push(fileCode);
  }
  const updatedForm = formWithApprovalAttachments(instance.form, approvalAttachmentField, attachmentCodes, approvalDefinitionForm);
  await client.approveApprovalTask({ approvalCode, instanceCode, taskId, userId: botUserId, form: updatedForm, comment: "Hệ thống Bot xuất file thông tin" });
  return "approved";
}
