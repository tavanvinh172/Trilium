# Chạy bộ dữ liệu Trilium qua Cloudflare Tunnel

Docker chạy Trilium và ghi SQLite vào `deploy/trilium-data/`. Cloudflare Tunnel chuyển HTTPS từ tên miền của bạn đến Trilium qua mạng Docker. Máy chạy Docker cần duy trì hoạt động để truy cập ứng dụng qua tên miền. [Tài liệu Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/get-started/)

## Chạy Trilium

Các lệnh bên dưới chạy từ thư mục gốc của dự án. Đặt image Personal Finance và bản sao dữ liệu đã giải nén lần lượt tại `deploy/trilium-finance-linux-arm64.tar.gz` và `deploy/trilium-data/`. Khi cập nhật một máy đang chạy Trilium, sao lưu thư mục dữ liệu hiện tại trước khi khởi động lại container.

```sh
docker load --input deploy/trilium-finance-linux-arm64.tar.gz
```

Compose dùng tag `triliumnext-local:personal-finance` cho `linux/arm64`. Nếu máy đích là `x86_64`, dùng image `linux/amd64` tương ứng và cập nhật `image` và `platform` trong Compose.

```sh
docker compose -f compose.migration.yml up -d --wait
curl --fail http://127.0.0.1:8080/api/health-check
```

Mở `http://127.0.0.1:8080` và đăng nhập bằng mật khẩu Trilium của bộ dữ liệu. Giữ thư mục dữ liệu, bản sao lưu, image đóng gói và token Tunnel trong kho lưu trữ riêng tư.

## Kết nối tên miền

1. Trong Cloudflare Dashboard, vào **Networking → Tunnels** và tạo một tunnel do Cloudflare quản lý. Lấy token của tunnel và lưu mỗi token trên một dòng trong `deploy/cloudflared-token.txt`. Đặt quyền `700` cho thư mục `deploy/` và `644` cho tệp token để tài khoản trong container `cloudflared` có thể đọc bản gắn chỉ đọc. [Tài liệu token Tunnel](https://developers.cloudflare.com/tunnel/reference/tunnel-tokens/)
2. Chạy connector cùng Trilium.

   ```sh
   docker compose -f compose.migration.yml --profile cloudflare up -d --wait
   docker compose -f compose.migration.yml --profile cloudflare logs --tail=30 cloudflared
   ```

3. Khi tunnel hiển thị **Healthy**, thêm một route **Published application** cho tên miền phụ của bạn và nhập Service URL `http://trilium:8080`. Mở `https://<tên-miền-của-bạn>` và kiểm tra đăng nhập. [Tài liệu tạo route](https://developers.cloudflare.com/tunnel/get-started/#publish-an-application)

Nếu dải `172.30.85.0/28` trùng với mạng hiện có trên máy đích, đặt `TRILIUM_DOCKER_SUBNET` thành một dải chưa dùng và `TRILIUM_TUNNEL_IP` thành một IP chưa dùng trong dải đó trước khi tạo mạng Compose.
