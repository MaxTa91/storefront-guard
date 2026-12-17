# Storefront Guard (bản dùng thử)

Khách nhập domain Shopify, hệ thống đọc sitemap, chọn trang và quét bằng trình duyệt thật. Không cần cài app Shopify.

## Quét những gì

- Homepage, 1 collection, 1 product còn hàng, 1 landing page (`/pages/...`), 1 blog post.
- Add to cart → cart → checkout, và nút Buy now nếu có. **Dừng ở trang checkout, không điền gì, không đặt đơn.**
- Gõ email và số điện thoại giả vào form trên storefront (không bấm gửi) để xem có bị gửi đi đâu.

## Mức cảnh báo

| Mức | Khi nào |
| --- | --- |
| High risk | Luồng mua bị chuyển sang domain lạ, hoặc domain lạ nhận email, phone, cart token, thông tin đơn, thẻ, dữ liệu cá nhân |
| Check this | Request tới domain lạ, chưa thấy dữ liệu nhạy cảm |
| Looks fine | Chỉ domain của store, Shopify, PayPal, Google, Facebook, TikTok, YouTube, hCaptcha (riêng `script.`, `docs.`, `drive.`, `sites.google.com` vẫn bị coi là domain lạ) |
| Scan incomplete | Có bước không kiểm tra được. Không bao giờ báo "fine" trong trường hợp này |

Luật nằm ở `src/rules.js`. Request analytics được ghi lại rồi chặn để không làm bẩn số liệu của shop.

## Chạy thử trên máy

```bash
npm install
npx playwright install chromium
npm start          # http://localhost:3000
npm test           # dùng shop giả lập, không cần mạng
```

Khi chạy local, nếu không đặt `ACCESS_CODES` thì không cần mã.

Máy macOS 13 không cài được Chromium của Playwright: dùng Chrome có sẵn với `BROWSER_CHANNEL=chrome npm start`.

## Bản demo tạm trên GitHub Codespaces

Chạy trên domain `*.app.github.dev`, không cần VPS. Cấu hình nằm ở `.devcontainer/devcontainer.json`.

```bash
gh auth refresh -h github.com -s codespace     # một lần, để gh được tạo codespace
gh secret set ACCESS_CODES --app codespaces --repo MaxTa91/storefront-guard
gh codespace create --repo MaxTa91/storefront-guard --branch main --machine basicLinux32gb
gh codespace ports visibility 3000:public -c <tên codespace>
gh codespace ports -c <tên codespace>          # link public của port 3000
```

Server tự chạy khi codespace khởi động (log ở `/tmp/storefront-guard.log`; khởi động lại: `gh codespace ssh -c <tên> -- bash /workspaces/storefront-guard/.devcontainer/start.sh`) và không chạy nếu thiếu `ACCESS_CODES`. Codespace tự dừng khi không có ai dùng (mặc định 30 phút, chỉnh tối đa 4 giờ trong GitHub Settings → Codespaces), lúc đó link ngừng hoạt động. Mở lại bằng `gh codespace ssh -c <tên>` hoặc trên github.com/codespaces. Giờ chạy trừ vào quota Codespaces của tài khoản.

## Đưa lên domain

Cần một VPS có Docker (đề xuất tối thiểu 2 vCPU, 4 GB RAM).

1. Trỏ bản ghi DNS `A` của domain (ví dụ `scan.tenmien.com`) về IP của VPS.
2. `git clone` repo này trên VPS.
3. `cp .env.example .env` rồi sửa `DOMAIN` và `ACCESS_CODES`.
4. `docker compose up -d --build`
5. Mở `https://scan.tenmien.com`, gửi link và mã cho khách.

## Giới hạn của bản này

- Chưa chạy trên shop Shopify thật, mới kiểm tra bằng shop giả lập. Theme lạ (cart drawer, nút tùy biến) có thể làm một bước báo "Could not test".
- Checkout của Shopify có thể chặn trình duyệt tự động.
- Mỗi lần quét một shop, các yêu cầu khác xếp hàng. Kết quả giữ trong bộ nhớ 1 giờ, khởi động lại là mất.
- Một lần ghé thăm không bắt được mọi code độc (code chỉ chạy với một số khách).
- Chưa có: merchant xác nhận app, so sánh với lần quét trước, lịch sử thay đổi theme, đoán app nguồn, phân tích bằng Claude.
- Domain lạ nhận dữ liệu có thể là app hợp lệ của shop, cần khách xác nhận.
