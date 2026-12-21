# Personal Finance

Personal Finance ghi sổ thu chi trong Trilium và dùng cùng dữ liệu cho báo cáo MCP, dashboard và các bảng Collection. Mỗi sổ dùng một tiền tệ, một múi giờ và số tiền nguyên theo đơn vị nhỏ nhất. Cấu hình mặc định là VND và `Asia/Ho_Chi_Minh`.

## Bắt đầu

1. Build hoặc triển khai phiên bản Trilium có module Finance. Bật **MCP Server** trong **Options → AI / LLM**.
2. Kết nối MCP theo một trong hai cách bên dưới. Gọi `finance_context`, sau đó gọi `finance_setup` nếu sổ chưa được tạo. Thao tác này tạo note **Personal Finance** dưới Root, cùng các bảng, tài khoản **Tiền mặt** với số dư mở sổ bằng 0 và danh mục mẫu tiếng Việt. Chạy lại với cùng cấu hình sẽ mở sổ hiện có.
3. Cung cấp [Finance_Instructions.txt](../Finance_Instructions.txt) cho ChatGPT, chẳng hạn trong phần hướng dẫn của dự án. Khi đã chọn kết nối MCP trong cuộc trò chuyện, nhắn “Hôm nay tôi ăn trưa 27k, cà phê 39k”. Kết quả là hai giao dịch với tổng chi **66.000 ₫**.
4. Mở note **Personal Finance** để xem dashboard. Chọn ngày, tuần, tháng, năm hoặc khoảng từ ngày đến ngày. Các liên kết cuối dashboard mở bảng tương ứng trong cây note. Dùng các công cụ Finance để cập nhật bản ghi.

### Kết nối ChatGPT trên web

ChatGPT dùng OAuth với MCP tùy chỉnh có dữ liệu riêng. Trilium có endpoint OAuth tùy chọn `/mcp/finance` chỉ công bố các công cụ `finance_*`. Dùng một nhà cung cấp OAuth hỗ trợ Authorization Code với PKCE, OAuth discovery và RFC 7662 Token Introspection. Trilium kiểm tra subject, audience, scope, thời hạn và trạng thái active từ introspection. [Hướng dẫn xác thực MCP của OpenAI](https://developers.openai.com/plugins/build/auth)

- Đăng ký client OAuth cho ChatGPT trên nhà cung cấp, dùng redirect URI hiển thị trong trang quản lý kết nối ChatGPT. Cấp cho client scope Finance và audience chính là URL đầy đủ của tài nguyên. Cấu hình một client cho Trilium gọi introspection qua `client_secret_basic` và có quyền kiểm tra access token do client ChatGPT nhận.
- Cấu hình các biến môi trường dưới đây trên máy chủ Trilium rồi khởi động lại. `SUBJECT` là giá trị `sub` của người dùng được phép ghi sổ trong kết quả introspection. `ISSUER` là issuer HTTPS hỗ trợ discovery. `RESOURCE` là địa chỉ HTTPS mà ChatGPT dùng để kết nối.

  | Biến môi trường | Ví dụ hoặc giá trị |
  | --- | --- |
  | `TRILIUM_FINANCE_MCP_RESOURCE` | `https://notes.example.com/mcp/finance` |
  | `TRILIUM_FINANCE_MCP_ISSUER` | `https://login.example.com/realms/personal` |
  | `TRILIUM_FINANCE_MCP_SUBJECT` | Subject của chủ sổ |
  | `TRILIUM_FINANCE_MCP_SCOPE` | Mặc định `trilium:finance` |
  | `TRILIUM_FINANCE_MCP_INTROSPECTION_CLIENT_ID` | Client ID của Trilium tại IdP |
  | `TRILIUM_FINANCE_MCP_INTROSPECTION_CLIENT_SECRET` | Mật khẩu client introspection, lưu trong trình quản lý secrets |

- Trong **ChatGPT → Plugins → Add custom MCP server**, nhập URL tài nguyên, chọn OAuth và hoàn tất đăng nhập. Nếu dùng proxy trước Trilium, chuyển tiếp cả `/mcp/finance` và `/.well-known/oauth-protected-resource/mcp/finance`. Sau khi cài, chọn plugin trong cuộc trò chuyện. Quyền workspace và thiết lập ChatGPT kiểm soát khả năng cài và xác nhận công cụ ghi. [Cách thêm custom MCP server](https://developers.openai.com/api/docs/guides/custom-mcp-server)

### Kết nối client hỗ trợ Bearer token

Dùng endpoint `/mcp` hiện có. Tạo token trong **Options → ETAPI**, cấu hình client gửi `Authorization: Bearer <token>` và chọn Streamable HTTP. Token ETAPI có quyền truy cập sổ note quá phạm vi Finance. Có thể dùng các công cụ Finance ngay trong AI chat tích hợp của Trilium sau khi đã cấu hình nhà cung cấp mô hình. [Hướng dẫn MCP của Trilium](User%20Guide/User%20Guide/AI/MCP.md)

## Quản lý sổ

| Nhu cầu | Cách thực hiện |
| --- | --- |
| Ghi thu, chi, chuyển khoản, trả thẻ, hoàn tiền | `finance_record` nhận tối đa 200 khoản trong một lần ghi. Sửa hoặc hủy qua `finance_update_transaction`. |
| Thêm tài khoản hoặc thẻ | `finance_configure` với `accounts`. Số dư mở sổ là số có dấu, dư nợ thẻ là số âm. Số dư mở sổ có hiệu lực từ ngày mở sổ. Sau khi có giao dịch hoặc sao kê, số dư và ngày mở sổ được cố định. |
| Danh mục và tài khoản mặc định | `finance_configure` với `categories`. Dùng `finance_set_default_account` để đổi tài khoản dùng cho các câu thiếu tên tài khoản. |
| Ngân sách | `finance_configure` với `budgets`. Chọn danh mục chi, ngày bắt đầu, hạn mức và kỳ tuần, tháng hoặc năm. Dashboard hiển thị ngân sách của kỳ chứa ngày cuối báo cáo, tính phần đã dùng đến ngày đó. |
| Mục tiêu | `finance_configure` với `goals`. Chỉ định một tài khoản tiết kiệm riêng và số tiền mục tiêu. Chuyển tiền vào tài khoản đó để cập nhật tiến độ. |
| Thanh toán định kỳ | `finance_configure` với `recurring`, theo tuần, tháng hoặc năm. Xem khoản đến hạn bằng `finance_recurring_due` và chủ động ghi nhận bằng `finance_post_recurring`. Lịch tháng lấy ngày gốc khi có thể, ví dụ 31/01 → 28/02 → 31/03. |
| Lịch sử | `finance_history` hiển thị bản ghi trước và sau mỗi lần sửa. Hủy một giao dịch giữ giao dịch để tra cứu và loại số tiền khỏi tổng hiện tại. |

Tiền chuyển giữa các tài khoản có hai bút toán số dư. Trả dư nợ làm giảm tiền trong tài khoản nguồn và giảm dư nợ, còn chi tiêu được ghi lúc mua qua thẻ. Hoàn tiền cần giao dịch chi gốc và không vượt tổng khoản chi đó. Hoàn tiền làm giảm chi tiêu ròng tính theo ngày nhận tiền.

## Nhập và đối chiếu sao kê

Chuẩn hóa file ngân hàng sang CSV UTF-8 dưới đây hoặc gửi các dòng có cấu trúc. Giữ mã ngoài ổn định và duy nhất theo tài khoản. Nếu ngân hàng thiếu ID, giữ một ID ổn định cho từng dòng gốc khi chuẩn hóa, kể cả khi hai khoản có cùng mô tả và giá trị. Mỗi lô có tối đa 200 dòng.

```csv
externalId,date,signedMinor,title
bank-001,2025-04-25,-27000,"Ăn trưa"
bank-002,2025-04-25,1000000,"Tiền vào tài khoản"
```

1. Gọi `finance_import_statement` với tài khoản tương ứng. Mỗi dòng vào trạng thái chờ đối chiếu.
2. Gọi `finance_statement_lines`. Gợi ý dựa trên tài khoản, số tiền có dấu và ngày gần nhau tối đa ba ngày.
3. Gọi `finance_reconcile` với `match` cho khoản đã ghi hoặc `post` để phân loại và ghi khoản thực sự thiếu. Khi khớp một giao dịch chuyển, mỗi tài khoản có thể đối chiếu một đầu. Để đổi kết quả, dùng `reopen`. Khi mở lại dòng từng được ghi từ sao kê, giao dịch đã ghi vẫn tồn tại và có thể được sửa, hủy hoặc khớp lại.
4. Gọi `finance_statement_balance` với ngày kết thúc và số dư cuối sao kê. Số chênh là số dư sổ trừ số dư sao kê. Quy ước dư nợ thẻ vẫn là số âm.

## Lưu trữ và kiểm thử

Các bảng dùng book note, promoted labels và relations. Lịch sử và biên nhận idempotency dùng note con nội bộ, được lưu cùng các thay đổi trong giao dịch SQLite sẵn có. Schema SQLite giữ nguyên. Khi sửa, tool kiểm tra `expectedVersion` để tránh ghi đè bản cập nhật khác. Khi thử lại, cùng `requestId` và cùng payload nhận lại kết quả cũ. Vận hành MCP ghi Finance tại một máy chủ chính để mọi lượt ghi đi qua cùng giao dịch. Các máy đồng bộ có thể xem bảng và dashboard sau khi nhận thay đổi.

Các phép tính xu hướng và tổng tiền cộng theo đơn vị nhỏ nhất. Báo cáo có kỳ từ ngày đầu đến hết ngày cuối và số dư lũy kế đến hết ngày cuối. File CSV cần được chuẩn hóa theo định dạng trên. Lệnh ghi sao kê và khoản định kỳ là thao tác chủ động.

```sh
pnpm --filter @triliumnext/server exec vitest run finance.spec.ts finance_mcp.spec.ts mcp.spec.ts collection_tools.spec.ts
pnpm --filter @triliumnext/client exec vitest run dashboard/finance
pnpm typecheck
```
