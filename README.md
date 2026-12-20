This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Gắn file xuất VAT vào phiếu Approval

Webhook của bot nhận sự kiện cập nhật task Approval tại `/api/bot/lark/events`. Khi task `PENDING` thuộc node **Hệ thống xuất file** của quy trình tăng giảm hàng hóa, bot dùng `Request No.` trên form để tìm `request no.` trong Base rồi thêm file từ `file xuất VAT` vào comment của phiếu. Comment hiển thị cùng phiếu và có file đính kèm.

Các biến môi trường cần có:

```env
LARK_BOT_APP_ID=cli_...
LARK_BOT_APP_SECRET=...
LARK_VERIFICATION_TOKEN=...
LARK_BOT_BASE_APP_TOKENS=KlNib1aTDaVGsOs7q2xltAojguf
LARK_VAT_APPROVAL_CODE=B7AB0E71-6E4D-4DF8-A9A2-1207A9068881
LARK_VAT_BASE_APP_TOKEN=KlNib1aTDaVGsOs7q2xltAojguf
LARK_VAT_TABLE_ID=tblgjUMxlHPVAqzc
LARK_VAT_APPROVAL_REQUEST_FIELD=Request No.
LARK_VAT_REQUEST_FIELD=request no.
LARK_VAT_FILE_FIELD=file xuất VAT
LARK_VAT_NODE_NAME=Hệ thống xuất file
```

Trong Developer Console, đặt callback URL của app trỏ tới `https://<host>/api/bot/lark/events` và đăng ký sự kiện `approval.task.status_changed_v4` với scope `approval:task:read`, ngoài event nhắn tin đang dùng. Bot cần quyền Approval để đọc phiếu/tạo comment, cùng quyền và quyền truy cập Base/attachment của app. Chỉ bật xử lý sau khi endpoint đã deploy; event URL verification dùng chung `LARK_VERIFICATION_TOKEN` và, nếu bật mã hóa sự kiện, `LARK_ENCRYPT_KEY`.

## Embedding in a workspace iframe

Set `FRAME_ANCESTORS` to a space-separated list of allowed ancestor origins, including scheme and optional port, for example:

```env
FRAME_ANCESTORS=https://workspace.example.com https://admin.example.com
```

The response uses this value in `Content-Security-Policy: frame-ancestors`. If it is unset, only same-origin framing is allowed (`'self'`). The session cookie is issued as `SameSite=None; Secure` for cross-site iframe requests, so the console must be served over HTTPS. Browsers or workspace policies may still block third-party cookies.

## Danh mục mã ngân sách

Mở mục **Mã ngân sách** trên thanh bên để tra cứu mã, khoản ngân sách, lọc theo nhóm/từ khóa và tải toàn bộ danh mục JSON.

Danh sách mã được lưu tại `data/budget-codes.json`; tên khoản ngân sách theo mã được lưu tại `data/budget-code-budget-items.json`. `app/lib/budget-codes.ts` kết hợp hai danh mục và suy ra quan hệ cha/con từ hậu tố hai hoặc bốn chữ số. Khi cập nhật ánh xạ, sửa các tệp JSON này rồi build/deploy lại ứng dụng. Các mã `ADS007- 01` đến `ADS007- 05` đã được bỏ khoảng trắng thừa; hai tiền tố `GOI` và `GOO` giữ nguyên theo danh sách cung cấp.

Khi import Excel, cột **Khoản ngân sách** được đối chiếu với tên khoản trong danh mục dùng chung để lấy **Mã ngân sách**. Tên khoản không khớp sẽ giữ lại mã ngân sách có sẵn trong file.

Trong tab **Mã ngân sách**, tải file Excel lên để kiểm tra mã ở mọi sheet. Các ô mã đang trống có ánh xạ sẽ được đánh dấu và có thể tải thành một file Excel mới đã điền mã; mã hiện có không bị ghi đè.

Mỗi file Excel có checkbox **File có mã ngân sách con**, mặc định được tích để giữ logic import hiện tại. Bỏ tích khi file chỉ xin mã cấp 1: mã có con trong danh mục được thêm `-00-00` (ví dụ `BOO002-00-00`), mã không có con giữ nguyên (ví dụ `BOO001`); các dòng mã con không được import ở chế độ này. Áp dụng cho cả layout tháng theo cột và Brand theo cột.

## Chạy ứng dụng

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
