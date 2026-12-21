import axios, { AxiosInstance } from "axios";
import { getConfig, isConfigComplete, type LarkConfig } from "./config";
export interface LarkRecord {
  record_id: string; // bỏ dấu ? — Lark luôn trả về field này với record đã tồn tại
  fields: Record<string, unknown>;
}

export interface LarkTable { table_id: string; name: string }

export interface LarkField {
  field_id: string;
  field_name: string;
  type: number;
  property?: {
    options?: { id?: string; name: string }[];
    type?: { data_type?: number; ui_type?: string; ui_property?: { options?: { id?: string; name: string }[] } };
  } | null;
}

export interface ListRecordsResult {
  items: LarkRecord[];
  hasMore: boolean;
  pageToken?: string;
  total: number;
}

export interface LarkSearchCondition {
  field_name: string;
  operator: "is";
  value: string[];
}

export interface ApprovalInstanceResponse {
  instance_code: string;
  approval_name: string;
  serial_number: string;
  status: string;
  start_time: string;
  end_time: string;
  form: string;
  task_list?: Array<{
    id?: string;
    task_id?: string;
    node_name?: string;
    status?: string;
    user_id?: string;
  }>;
}

export interface ApprovalAttachment {
  url: string;
  fileToken?: string;
  title: string;
  fileSize: number;
  type: "file" | "image";
  extra?: string;
}

/** Tên hiển thị dễ hiểu cho loại field của Lark Base */
export const FIELD_TYPE_LABEL: Record<number, string> = {
  1: "Văn bản",
  2: "Số",
  3: "Lựa chọn đơn",
  4: "Lựa chọn nhiều",
  5: "Ngày giờ",
  7: "Checkbox",
  11: "Người dùng",
  13: "Số điện thoại",
  15: "Liên kết",
  17: "Tệp đính kèm",
  18: "Lookup",
  19: "Công thức",
  20: "Công thức/Rollup",
  1001: "Thời gian tạo",
  1002: "Thời gian sửa cuối",
  1003: "Người tạo",
  1004: "Người sửa cuối",
  1005: "Số tự động",
};

class LarkApiError extends Error {
  constructor(message: string, readonly apiCode?: number,
    readonly reason?: "app_credentials_missing" | "base_table_missing") { super(message); }
}
/** Hàm dọn dẹp và chuẩn hóa dữ liệu để tránh lỗi TextFieldConvFail */
// // type: kiểu field thật lấy từ listFields() — 2 = Số, còn lại mặc định coi là Văn bản
// function sanitizeFieldValue(value: unknown, fieldType?: number): unknown {
//   if (value === null || value === undefined) {
//     return "";
//   }

//   if (typeof value === "object") {
//     if (Array.isArray(value) && value.length > 0 && "type" in value[0]) {
//       return value;
//     }
//     return JSON.stringify(value);
//   }

//   // Field Số (type 2): ép về number thật, không để lọt string
//   if (fieldType === 2) {
//     if (typeof value === "number") return value;
//     const num = Number(value);
//     return Number.isFinite(num) ? num : value;
//   }

//   // Field khác (mặc định coi là Text): ép về string
//   return String(value);
// }
/** Chuẩn hóa null/undefined và object — áp dụng cho MỌI trường hợp, không phụ thuộc field type. */
function normalizeRawValue(value: unknown): unknown {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "object") {
    if (Array.isArray(value) && value.length > 0) {
      const firstItem = value[0];
      const isRichText = typeof firstItem === "object" && firstItem !== null && "type" in firstItem;
      const isAttachmentList = value.every(
        (item) => typeof item === "object" && item !== null && "file_token" in item
      );
      if (isRichText || isAttachmentList) return value;
    }
    return JSON.stringify(value);
  }
  return value; // number/string/boolean — GIỮ NGUYÊN kiểu gốc, không đoán
}


/** Ép kiểu theo field type THẬT — chỉ áp dụng khi caller biết chắc field type (có fieldTypeMap).
 * Không dùng làm default, để tránh phá vỡ các luồng vốn đã tự parse đúng kiểu (import Excel, v.v.) */
function coerceByFieldType(value: unknown, fieldType: number): unknown {
  if (typeof value === "object") return value; // rich text array/json string đã xử lý ở normalizeRawValue

  if (fieldType === 2) {
    // Field Số: ép về number thật
    if (typeof value === "number") return value;
    const num = Number(value);
    return Number.isFinite(num) ? num : value;
  }

  // Field khác (Văn bản...): ép về string
  return typeof value === "string" ? value : String(value);
}

function sanitizeFieldValue(value: unknown, fieldType?: number): unknown {
  const normalized = normalizeRawValue(value);
  if (fieldType === undefined) return normalized; // KHÔNG đoán kiểu nếu không biết field type thật
  return coerceByFieldType(normalized, fieldType);
}
export class LarkBaseClient {
  private http: AxiosInstance;
  private accessToken = "";
  private tokenExpiry = 0;
  private readonly config: LarkConfig;

  constructor(options?: { signal?: AbortSignal; timeoutMs?: number; config?: LarkConfig }) {
    this.config = { ...(options?.config ?? getConfig()) };
    const { apiBaseUrl } = this.config;
    this.http = axios.create({
      baseURL: apiBaseUrl,
      headers: { "Content-Type": "application/json" },
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.signal || options?.timeoutMs ? { timeout: options?.timeoutMs ?? 12000 } : {}),
    });
  }

  private async getAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.tokenExpiry) return this.accessToken;

    const { appId, appSecret } = this.config;
    if (!appId || !appSecret) {
      throw new LarkApiError("Chưa cấu hình App ID / App Secret. Vào trang Cài đặt để nhập.", undefined, "app_credentials_missing");
    }

    const res = await this.http.post("/auth/v3/tenant_access_token/internal", {
      app_id: appId,
      app_secret: appSecret,
    });

    if (res.data.code !== 0) {
      throw new LarkApiError(`Lark auth lỗi (code ${res.data.code}): ${res.data.msg}`, res.data.code);
    }

    this.accessToken = res.data.tenant_access_token;
    this.tokenExpiry = Date.now() + (res.data.expire - 300) * 1000;
    return this.accessToken;
  }

  private async authHeader() {
    const token = await this.getAccessToken();
    return { Authorization: `Bearer ${token}` };
  }

  async replyText(messageId: string, text: string, uuid: string): Promise<void> {
    const headers = await this.authHeader();
    const res = await this.http.post(`/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
      msg_type: "text",
      content: JSON.stringify({ text }),
      uuid,
    }, { headers, timeout: 15000 });
    if (res.data.code !== 0) throw new LarkApiError(`Lark reply failed (${res.data.code})`, res.data.code);
  }

  async uploadAttachment(fileName: string, fileBytes: Uint8Array): Promise<string> {
    const headers = await this.authHeader();
    const { apiBaseUrl, baseAppToken } = this.config;
    const formData = new FormData();
    formData.set("file_name", fileName);
    formData.set("parent_type", "bitable_file");
    formData.set("parent_node", baseAppToken);
    formData.set("extra", JSON.stringify({ drive_route_token: baseAppToken }));
    formData.set("size", String(fileBytes.byteLength));
    const blobBytes = new ArrayBuffer(fileBytes.byteLength);
    new Uint8Array(blobBytes).set(fileBytes);
    formData.set("file", new Blob([blobBytes], { type: "application/octet-stream" }), fileName);

    const response = await fetch(`${apiBaseUrl.replace(/\/+$/, "")}/drive/v1/medias/upload_all`, {
      method: "POST",
      headers,
      body: formData,
    });
    const result = await response.json();
    if (!response.ok || result.code !== 0 || typeof result.data?.file_token !== "string") {
      throw new LarkApiError(`Tải ảnh lên Lark thất bại (code ${result.code ?? response.status}): ${result.msg ?? response.statusText}`);
    }
    return result.data.file_token;
  }

  private tablePath(suffix = "") {
    const { baseAppToken, tableId } = this.config;
    if (!baseAppToken || !tableId) {
      throw new LarkApiError("Chưa cấu hình Base App Token / Table ID. Vào trang Cài đặt để nhập.", undefined, "base_table_missing");
    }
    return `/bitable/v1/apps/${baseAppToken}/tables/${tableId}${suffix}`;
  }

  async listTables(): Promise<LarkTable[]> {
    const headers = await this.authHeader();
    if (!this.config.baseAppToken) throw new LarkApiError("Missing bot Base token", undefined, "base_table_missing");
    const tables: LarkTable[] = [];
    const tokens = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = await this.http.get(`/bitable/v1/apps/${encodeURIComponent(this.config.baseAppToken)}/tables`, {
        headers, params: { page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) },
      });
      if (res.data.code !== 0) throw new LarkApiError("List tables failed", res.data.code);
      const data = res.data.data;
      if (!Array.isArray(data?.items)) throw new Error("Invalid table list");
      for (const table of data.items) {
        if (typeof table.table_id !== "string" || !/^tbl[a-zA-Z0-9]+$/.test(table.table_id) || typeof table.name !== "string") throw new Error("Invalid table metadata");
        tables.push({ table_id: table.table_id, name: table.name });
      }
      if (!data.has_more) return tables;
      if (typeof data.page_token !== "string" || !data.page_token || tokens.has(data.page_token)) throw new Error("Invalid table pagination");
      pageToken = data.page_token;
      tokens.add(data.page_token);
    }
    throw new Error("Table discovery limit exceeded");
  }

  async listFields(): Promise<LarkField[]> {
    const headers = await this.authHeader();

    const allFields: LarkField[] = [];
    let pageToken: string | undefined;

    do {
      const params: Record<string, unknown> = { page_size: 100 };
      if (pageToken) params.page_token = pageToken;

      const res = await this.http.get<any>(this.tablePath("/fields"), { headers, params });
      if (res.data.code !== 0) {
        throw new LarkApiError(`Lấy danh sách field lỗi (code ${res.data.code}): ${res.data.msg}`, res.data.code);
      }

      const d = res.data.data;
      allFields.push(...(d.items ?? []));
      pageToken = d.has_more ? d.page_token : undefined;
    } while (pageToken);

    return allFields;
  }

  async getApprovalInstance(instanceCode: string): Promise<ApprovalInstanceResponse> {
    const headers = await this.authHeader();
    let res;
    try {
      res = await this.http.get<{
        code: number;
        msg: string;
        data: ApprovalInstanceResponse;
      }>(`/approval/v4/instances/${encodeURIComponent(instanceCode)}`, {
        headers,
        params: { locale: "zh-CN" },
      });
    } catch (error: unknown) {
      if (axios.isAxiosError(error)) {
        const responseData: unknown = error.response?.data;
        const details = typeof responseData === "object" && responseData !== null
          ? responseData as Record<string, unknown>
          : {};
        const apiCode = typeof details.code === "number" ? details.code : undefined;
        const apiMessage = typeof details.msg === "string"
          ? details.msg
          : typeof details.message === "string"
            ? details.message
            : error.message;
        const status = error.response?.status;
        throw new LarkApiError(
          `Tra cứu phiếu Approval thất bại${status ? ` (HTTP ${status}` : ""}${apiCode !== undefined ? `${status ? ", " : " ("}code ${apiCode}` : ""}${status || apiCode !== undefined ? ")" : ""}: ${apiMessage}`,
          apiCode
        );
      }
      throw error;
    }
    if (res.data.code !== 0) {
      throw new LarkApiError(
        `Tra cứu phiếu Approval lỗi (code ${res.data.code}): ${res.data.msg}`,
        res.data.code
      );
    }
    return res.data.data;
  }

  async getApprovalDefinitionForm(approvalCode: string): Promise<string> {
    const headers = await this.authHeader();
    const res = await this.http.get<{
      code: number;
      msg: string;
      data?: { form?: unknown };
    }>(`/approval/v4/approvals/${encodeURIComponent(approvalCode)}`, { headers });
    if (res.data.code !== 0) {
      throw new LarkApiError(`Láº¥y form Ä‘á»‹nh nghÄ©a Approval lá»—i (code ${res.data.code}): ${res.data.msg}`, res.data.code);
    }
    if (typeof res.data.data?.form !== "string") throw new Error("Approval definition did not return its form schema.");
    return res.data.data.form;
  }

  async listApprovalComments(instanceCode: string, userId: string): Promise<string[]> {
    const headers = await this.authHeader();
    const res = await this.http.get<{
      code: number;
      msg: string;
      data?: { items?: Array<{ content?: string }> };
    }>(`/approval/v4/instances/${encodeURIComponent(instanceCode)}/comments`, {
      headers,
      params: { page_size: 100, user_id_type: "user_id", user_id: userId },
    });
    if (res.data.code !== 0) throw new LarkApiError(`Láº¥y comment Approval lá»—i (code ${res.data.code}): ${res.data.msg}`, res.data.code);
    return (res.data.data?.items ?? []).map(item => item.content ?? "");
  }

  async createApprovalComment(instanceCode: string, userId: string, text: string, files: ApprovalAttachment[]): Promise<void> {
    const headers = await this.authHeader();
    const res = await this.http.post(`/approval/v4/instances/${encodeURIComponent(instanceCode)}/comments`, {
      content: JSON.stringify({ text, files }),
      disable_bot: true,
    }, { headers, params: { user_id_type: "user_id", user_id: userId } });
    if (res.data.code !== 0) throw new LarkApiError(`ThÃªm file vÃ o phiáº¿u Approval lá»—i (code ${res.data.code}): ${res.data.msg}`, res.data.code);
  }

  async uploadApprovalFile(
    fileName: string,
    fileUrl: string,
    fileToken?: string,
    bitableContext?: { tableId: string; fieldId: string; recordId: string },
  ): Promise<string> {
    let fileResponse: Response;
    if (fileToken) {
      const headers = await this.authHeader();
      const { apiBaseUrl } = this.config;
      const params = new URLSearchParams();
      if (bitableContext) {
        params.set("extra", JSON.stringify({
          bitablePerm: {
            tableId: bitableContext.tableId,
            attachments: {
              [bitableContext.fieldId]: {
                [bitableContext.recordId]: [fileToken],
              },
            },
          },
        }));
      }
      fileResponse = await fetch(
        `${apiBaseUrl.replace(/\/+$/, "")}/drive/v1/medias/${encodeURIComponent(fileToken)}/download${params.size ? `?${params}` : ""}`,
        { headers, signal: AbortSignal.timeout(20000) },
      );
    } else {
      const source = new URL(fileUrl);
      if (source.protocol !== "https:") throw new Error("VAT file URL must use HTTPS.");
      fileResponse = await fetch(source, { signal: AbortSignal.timeout(20000) });
    }
    if (!fileResponse.ok) {
      const body = await fileResponse.text();
      let apiMessage = fileResponse.statusText;
      try {
        const details = JSON.parse(body) as { msg?: unknown; message?: unknown };
        apiMessage = typeof details.msg === "string" ? details.msg : typeof details.message === "string" ? details.message : apiMessage;
      } catch {
        // Download errors may be plain text or HTML; do not log their body.
      }
      throw new Error(`VAT file download failed (${fileResponse.status}${apiMessage ? `: ${apiMessage}` : ""}).`);
    }
    const bytes = await fileResponse.arrayBuffer();
    if (!bytes.byteLength || bytes.byteLength > 50 * 1024 * 1024) throw new Error("VAT file must be between 1 byte and 50 MB.");

    const headers = await this.authHeader();
    const formData = new FormData();
    formData.set("name", fileName);
    formData.set("type", "attachment");
    formData.set("content", new Blob([bytes], { type: fileResponse.headers.get("content-type") || "application/octet-stream" }), fileName);
    const approvalUploadUrl = `${new URL(this.config.apiBaseUrl).origin}/approval/openapi/v2/file/upload`;
    const response = await fetch(approvalUploadUrl, {
      method: "POST",
      headers,
      body: formData,
      signal: AbortSignal.timeout(25000),
    });
    const result = await response.json();
    if (!response.ok || result.code !== 0 || typeof result.data?.code !== "string") {
      throw new LarkApiError(`Approval file upload failed (${result.code ?? response.status}): ${result.msg ?? response.statusText}`, result.code);
    }
    return result.data.code;
  }

  async approveApprovalTask(input: {
    approvalCode: string;
    instanceCode: string;
    taskId: string;
    userId: string;
    form: string;
    comment: string;
  }): Promise<void> {
    const headers = await this.authHeader();
    const res = await this.http.post("/approval/v4/tasks/approve", {
      approval_code: input.approvalCode,
      instance_code: input.instanceCode,
      task_id: input.taskId,
      user_id: input.userId,
      comment: input.comment,
      form: input.form,
    }, { headers, params: { user_id_type: "user_id" } });
    if (res.data.code !== 0) throw new LarkApiError(`Bot khÃ´ng duyá»‡t Ä‘Æ°á»£c Approval task (code ${res.data.code}): ${res.data.msg}`, res.data.code);
  }

  async subscribeApprovalEvents(approvalCode: string): Promise<void> {
    const headers = await this.authHeader();
    try {
      const res = await this.http.post<{
        code: number;
        msg: string;
      }>(
        `/approval/v4/approvals/${encodeURIComponent(approvalCode)}/subscribe`,
        {},
        { headers },
      );
      // Lark returns 1390007 when this approval definition is already subscribed.
      if (res.data.code === 1390007) return;
      if (res.data.code !== 0) {
        throw new LarkApiError(`Lark approval event subscription failed (${res.data.code}): ${res.data.msg}`, res.data.code);
      }
    } catch (error: unknown) {
      if (axios.isAxiosError(error)) {
        const response = error.response?.data as { code?: unknown; msg?: unknown; message?: unknown } | undefined;
        const code = typeof response?.code === "number" ? response.code : undefined;
        if (code === 1390007) return;
        const message = typeof response?.msg === "string"
          ? response.msg
          : typeof response?.message === "string"
            ? response.message
            : error.message;
        const status = error.response?.status;
        throw new LarkApiError(
          `Lark approval event subscription failed${status ? ` (HTTP ${status}` : ""}${code !== undefined ? `${status ? ", " : " ("}code ${code}` : ""}${status || code !== undefined ? ")" : ""}: ${message}`,
          code,
        );
      }
      throw error;
    }
  }

  async listRecords(options?: {
    filter?: string;
    pageSize?: number;
    pageToken?: string;
    fieldNames?: string[];
  }): Promise<ListRecordsResult> {
    const headers = await this.authHeader();
    const params: Record<string, unknown> = {
      page_size: options?.pageSize ?? 20,
      // Bắt buộc để Lark TÍNH và trả về giá trị các field loại Lookup/Formula/Rollup/
      // CreatedTime/ModifiedTime — thiếu param này, các field đó luôn về rỗng dù có
      // liệt kê tên trong field_names, và Lark KHÔNG báo lỗi gì cả.
      automatic_fields: true,
    };
    if (options?.filter) params.filter = options.filter;
    if (options?.pageToken) params.page_token = options.pageToken;
    if (options?.fieldNames?.length) {
      params.field_names = JSON.stringify(options.fieldNames);
    }

    const res = await this.http.get<any>(this.tablePath("/records"), { headers, params });
    if (res.data.code !== 0) {
      throw new LarkApiError(`Lấy danh sách record lỗi (code ${res.data.code}): ${res.data.msg}`, res.data.code);
    }
    const d = res.data.data;
    return {
      items: d.items ?? [],
      hasMore: Boolean(d.has_more),
      pageToken: d.page_token,
      total: d.total ?? 0,
    };
  }
  async searchRecords(options: {
    conditions: LarkSearchCondition[];
    pageSize?: number;
    pageToken?: string;
    fieldNames?: string[];
  }): Promise<ListRecordsResult> {
    const headers = await this.authHeader();
    const res = await this.http.post(this.tablePath("/records/search"), {
      automatic_fields: true,
      field_names: options.fieldNames,
      filter: { conjunction: "and", conditions: options.conditions },
    }, {
      headers,
      params: { page_size: options.pageSize ?? 500, ...(options.pageToken ? { page_token: options.pageToken } : {}) },
    });
    if (res.data.code !== 0) {
      throw new LarkApiError(`Tìm record lỗi (code ${res.data.code}): ${res.data.msg}`, res.data.code);
    }
    const data = res.data.data;
    return { items: data.items ?? [], hasMore: Boolean(data.has_more), pageToken: data.page_token, total: data.total ?? 0 };
  }

  /** Lấy CHÍNH XÁC 1 record theo record_id — dùng để xác minh trực tiếp record có tồn tại trong
   * đúng Base/Table đang cấu hình hay không (hữu ích khi debug "audit log có, nhưng Base không thấy"). */
  async getRecord(recordId: string): Promise<LarkRecord | null> {
    const headers = await this.authHeader();
    try {
      const res = await this.http.get<any>(this.tablePath(`/records/${recordId}`), {
        headers,
        params: { automatic_fields: true }, // như trên — cần cho Lookup/Formula
      });
      if (res.data.code !== 0) {
        throw new LarkApiError(`Lấy record lỗi (code ${res.data.code}): ${res.data.msg}`);
      }
      return res.data.data.record;
    } catch (err: any) {
      if (err.response?.status === 404 || err.response?.data?.code === 1254043) {
        return null;
      }
      throw err;
    }
  }
  async createRecord(
    fields: Record<string, unknown>,
    fieldTypeMap?: Map<string, number>
  ): Promise<LarkRecord> {
    const headers = await this.authHeader();

    const sanitizedFields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
      sanitizedFields[key] = sanitizeFieldValue(value, fieldTypeMap?.get(key));
    }

    const res = await this.http.post<any>(this.tablePath("/records"), { fields: sanitizedFields }, { headers });
    if (res.data.code !== 0) {
      throw new LarkApiError(`Tạo record lỗi (code ${res.data.code}): ${res.data.msg}`);
    }
    return res.data.data.record;
  }

  async batchCreateRecords(
    recordsFields: Record<string, unknown>[],
    fieldTypeMap?: Map<string, number>
  ): Promise<LarkRecord[]> {
    const headers = await this.authHeader();

    const sanitizedRecords = recordsFields.map((f) => {
      const sanitizedFields: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(f)) {
        sanitizedFields[key] = sanitizeFieldValue(value, fieldTypeMap?.get(key));
      }
      return { fields: sanitizedFields };
    });

    const res = await this.http.post(this.tablePath("/records/batch_create"), { records: sanitizedRecords }, { headers });
    if (res.data.code !== 0) {
      throw new LarkApiError(`Tạo hàng loạt record lỗi (code ${res.data.code}): ${res.data.msg}`);
    }
    return res.data.data.records;
  }


  async updateRecord(
    recordId: string,
    fields: Record<string, unknown>,
    fieldTypeMap?: Map<string, number>
  ): Promise<LarkRecord> {
    const headers = await this.authHeader();

    const sanitizedFields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
      sanitizedFields[key] = sanitizeFieldValue(value, fieldTypeMap?.get(key));
    }

    const res = await this.http.put<any>(
      this.tablePath(`/records/${recordId}`),
      { fields: sanitizedFields },
      { headers }
    );

    if (res.data.code !== 0) {
      throw new LarkApiError(`Cập nhật record lỗi (code ${res.data.code}): ${res.data.msg}`);
    }
    return res.data.data.record;
  }

  async deleteRecord(recordId: string): Promise<void> {
    const headers = await this.authHeader();
    const res = await this.http.delete<any>(this.tablePath(`/records/${recordId}`), { headers });
    if (res.data.code !== 0) {
      throw new LarkApiError(`Xóa record lỗi (code ${res.data.code}): ${res.data.msg}`);
    }
  }
  /**
 * Đọc TẤT CẢ record khớp điều kiện filter (Lark filter syntax), tự động phân trang.
 * filter ví dụ: `CurrentValue.[Số tiền TGĐ duyệt]<0`
 */
  async findRecordsByFilter(
    filter: string,
    fieldNames?: string[]
  ): Promise<LarkRecord[]> {
    const all: LarkRecord[] = [];
    let pageToken: string | undefined;

    do {
      const result = await this.listRecords({
        filter,
        pageSize: 100,
        pageToken,
        fieldNames,
      });
      all.push(...result.items);
      pageToken = result.hasMore ? result.pageToken : undefined;
    } while (pageToken);

    return all;
  }

  /**
   * Xóa hàng loạt record theo record_id, tự chia batch tối đa 500/lần (giới hạn của Lark).
   * Trả về danh sách id xóa thành công / thất bại để dễ log lại.
   */
  async batchDeleteRecords(
    recordIds: string[]
  ): Promise<{ deleted: string[]; failed: string[] }> {
    const headers = await this.authHeader();
    const deleted: string[] = [];
    const failed: string[] = [];

    for (let i = 0; i < recordIds.length; i += 500) {
      const chunk = recordIds.slice(i, i + 500);
      try {
        const res = await this.http.post<any>(
          this.tablePath("/records/batch_delete"),
          { records: chunk },
          { headers }
        );
        if (res.data.code !== 0) {
          throw new LarkApiError(
            `Xóa hàng loạt record lỗi (code ${res.data.code}): ${res.data.msg}`
          );
        }
        deleted.push(...chunk);
      } catch (err) {
        failed.push(...chunk);
      }
    }

    return { deleted, failed };
  }

  /**
   * Hàm tiện ích cấp cao: tìm các record có field "Số tiền TGĐ duyệt" âm.
   * fieldName truyền vào phòng trường hợp tên cột khác đi ở base khác.
   */
  async findNegativeApprovedAmountRecords(
    fieldName = "Số tiền TGĐ duyệt"
  ): Promise<LarkRecord[]> {
    return this.findRecordsByFilter(`CurrentValue.[${fieldName}]<0`, [
      fieldName,
    ]);
  }
}

export function getLarkClient(): LarkBaseClient {
  const cfg = getConfig();
  if (!isConfigComplete(cfg)) {
    throw new LarkApiError(
      "Chưa cấu hình đầy đủ  / App Secret / Base Token / Table ID. Vào trang Cài đặt để nhập."
    );
  }
  return new LarkBaseClient({ config: cfg });
}
