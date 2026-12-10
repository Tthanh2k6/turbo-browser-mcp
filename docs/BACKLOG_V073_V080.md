# Backlog lỗi & tính năng phát hiện từ 21 lượt Benchmark 7 Model + thực chiến (25/11/2026)

Nguồn phát hiện: Phân tích trực tiếp 21 file `stream.jsonl` của 7 model (`Haiku 5.5`, `Sonnet 5.5`, `Opus 5.5`, `Gemini 4 Hydrogen`, `Argon`, `Neon`, `Carbon`) và nhật ký chạy thật trên `dev.to`, `LinkedIn`, `Reddit` ngày `24–25/11/2026`.

---

## Phần A — 6 Lỗi thực tế cần sửa ngay ở `v0.7.3` (ưu tiên cao nhất vì gây tốn turn / treo timeout)

### 1. [BUG - Nặng] `inspect_compact` ẩn giá trị đã chọn của `<button role="combobox">` có `aria-label` và ẩn tên file của `<input type="file">`
- **Bằng chứng trong transcript (`haiku_application`, `opus_application`):**
  Sau khi `smart_fill_form` đã chọn thành công `"Region 150"` (cập nhật `button.textContent = "Region 150"`) và đính kèm `attachment.pdf`, snapshot trả về vẫn in:
  ```text
  [f0:e3] <button:combobox> "Region"
  [f0:e4] <input:file> "Attachment" [req]
  ```
  Vì `aria-label="Region"` ghi đè tên nhãn mà không in `val="Region 150"`, đồng thời `<input:file>` không in `val="attachment.pdf"`, `Haiku 5.5` tưởng `smart_fill_form` thất bại nên tốn thêm **5 lượt gọi thừa** để bấm mở và chọn lại `Region 150`; `Opus 5.5` cũng mất thêm 1 lượt `inspect_compact(all)` kiểm tra lại.
- **Cách sửa (`src/dom-engine.mjs`):**
  - Với `[role="combobox"]` / `[aria-haspopup="listbox"]` không phải `<input>`: nếu `textContent` hiển thị khác với nhãn `aria-label` / `<label>`, in kèm `val="<textContent rút gọn>"`.
  - Với `<input type="file">`: nếu `el.files && el.files.length > 0`, in `val="<tên file>"` (ví dụ `val="attachment.pdf"` hoặc `val="2 files: a.pdf, b.pdf"`).

### 2. [BUG - Nặng] Bước `wait` với `textNew` bên trong `batch_actions` tự timeout oan `8.000 ms`
- **Bằng chứng trong transcript (`haiku_catalog`):**
  Model gọi `batch_actions` gồm `[fill("adapter"), check("In-stock"), click("Search"), wait({ textNew: "results" }), extract()]`. Bước 2 (`click`) đã điều hướng xong sang trang kết quả có chữ `"results"` trước khi kết thúc bước 2. Khi sang bước 3 (`wait`), `actFast('wait')` mới chụp tập text ban đầu nên coi chữ `"results"` vừa hiện ở bước 2 là "chữ cũ có sẵn" -> treo hết `8.634 ms` rồi báo lỗi `Timed out after 8000ms waiting for new "results"`, cắt đứt bước `extract` phía sau!
- **Cách sửa (`src/dom-engine.mjs`):**
  Trong `batchActions`, ghi nhận baseline text trước mỗi bước gây thay đổi (`click`, `press`, `fill`, `smart_fill_form`, `navigate`) để nếu bước kế tiếp là `wait({ textNew })`, nó so sánh với trạng thái **trước cú click** thay vì sau cú click.

### 3. [BUG - Vừa] `expect.textNew` treo oan `10.000 ms` khi chữ cần kiểm đã được gõ vào ô soạn thảo trước lúc bấm Gửi
- **Bằng chứng thực chiến (`LinkedIn` `24/11 12:56`):**
  Điền link GitHub vào ô bình luận `[contenteditable]` ở lượt 1, sang lượt 2 bấm `"Bình luận"` kèm `expect: { textNew: "github.com/..." }`. Do text đang nằm trong ô editor được tính vào baseline trước cú click, `expect.textNew` chờ hết `10.137 ms` rồi trả `submitVerified: false` dù bình luận đã đăng thành công trong `< 1s`.
- **Cách sửa (`src/guards.mjs` / `src/dom-engine.mjs`):**
  Khi chụp tập text baseline trước lúc click cho `textNew`, bỏ qua giá trị và nội dung bên trong `<input>`, `<textarea>`, và phần tử `[contenteditable="true"]`.

### 4. [BUG - Vừa] Thiếu mô tả `option` cho ARIA combobox trong schema `smart_fill_form`
- **Bằng chứng trong transcript (`sonnet_application`):**
  `Sonnet 5.5` chỉ truyền 3 trường (`Name`, `Email`, `Attachment`) vào `smart_fill_form` và bỏ qua `<button:combobox> "Region"`, sau đó tốn **4 lượt `act_fast` lẻ** để tự bấm mở, gõ tìm kiếm và chọn `Region 150`. Nguyên nhân: trong `smart_fill_form` schema, thuộc tính `option` không có `description` nói rõ nó hỗ trợ cả `<select>` lẫn `[role="combobox"]` (kể cả combobox mở ô search).
- **Cách sửa (`src/index.mjs`):**
  Thêm mô tả siêu ngắn (~8 token) cho `option`: `"Option text/value for <select> or role=combobox."` (tiết kiệm 3–4 turns trên Sonnet).

### 5. [BUG - Vừa] `act_fast` và `batch_actions` từ chối định vị bằng `label` dù `README.md` ghi có hỗ trợ
- **Bằng chứng thực chiến (`dev.to` `24/11 14:08`):**
  Gọi `{ "action": "fill", "label": "Reply to a comment...", "value": "..." }` báo lỗi `"Target requires ref, selector, or text."` vì `resolveTarget` chưa nối trường `label` (vốn chỉ đang dùng cho `select`).
- **Cách sửa (`src/dom-engine.mjs`):**
  Khi không có `ref`/`selector`/`text` và `action !== 'select'`, nếu có `label` dạng chuỗi thì định vị qua `frame.getByLabel(label).first()`.

### 6. [BUG - Nhỏ] `batch_actions` `navigate` chặn `about:blank` + mất cảnh báo rớt CDP sau khi nén ngữ cảnh
- `tabs_batch` cho phép `url: "about:blank"`, nhưng `batch_actions` `{ action: "navigate", url: "about:blank" }` ném lỗi `"navigate requires an HTTP(S) URL"`.
- Khi `--mode auto` rớt từ CDP xuống trình duyệt `launch` trắng không có cookie, `takeConnectionNote()` xoá cảnh báo sau lượt đầu; cần giữ cờ gọn `"degraded":"headless-fallback"` (~5 token chỉ khi bị rớt) để agent không quên sau khi nén ngữ cảnh.

---

## Phần B — 4 Tính năng mới có ROI cao nhất rút ra từ 21 lượt chạy (cho `v0.7.3` – `v0.8.0`)

### 1. `returnSnapshot: true` ngay trong `tabs_batch` (`open` / `navigate`) — Cắt chắc chắn 100% lượt thứ 2
- **Số liệu chứng minh:** Cả **21/21 lượt chạy** của cả 7 model đều bắt đầu bằng cặp 2 lượt cố định: `Turn 1: tabs_batch(open/navigate)` -> `Turn 2: inspect_compact(...)`.
- Cho phép truyền `returnSnapshot: true` (`snapshotMode`, `snapshotMaxChars`, `snapshotQuery`) trong `tabs_batch` cắt đứt 1 vòng gọi model ở **mọi tác vụ** (`-3 turns` trên bộ benchmark 3 bài, tiết kiệm ~`90.000–110.000` cached input tokens).

### 2. Tự động fallback sang đọc nội dung trang (`auto-article`) khi `returnSnapshot: true` gặp trang biên nhận có 0 phần tử tương tác
- **Số liệu chứng minh:** Ở cuối bài `application` và `booking`, sau khi bấm `Submit` / `Confirm` chuyển sang trang `/receipt` (chỉ có chữ `Receipt APP-000001`, không có nút bấm hay ô nhập nào), `returnSnapshot: true` (mặc định `mode: "interactive"`) trả về danh sách rỗng -> làm cả `Opus`, `Haiku`, `Argon`, `Carbon`, `Neon`, `Hydrogen` đều phải tốn thêm 1 bước `extract` hoặc 1 lượt `inspect_compact(article)` nữa để đọc mã biên nhận!
- **Thiết kế:** Khi `returnSnapshot: true` ở chế độ mặc định (`interactive`) thấy trang đích có `0` phần tử tương tác (hoặc vừa điều hướng sang trang mới có `< 2` nút bấm), tự động đính kèm đoạn text rút gọn của `<main>`/`<body>` (tối đa `800` ký tự) ngay trong cùng kết quả. Cắt thêm **1 turn** ở mọi luồng nộp đơn/thanh toán/đặt lịch!

### 3. `collect` đa trang có nút phân trang (`nextSelector` / `nextText` + `maxPages`) trong `batch_actions`
- **Số liệu chứng minh:** Ở bài `catalog` (4 trang), `Hydrogen` phải gọi `10` lệnh MCP (`evaluate_js` rời từng trang), còn các model khác phải tự viết chuỗi 7–8 bước lặp `navigate + extract + navigate + extract...`.
- Mở rộng bước `collect` hỗ trợ cả cuộn vô tận (`scrolls`) lẫn bấm nút sang trang kế tiếp (`nextText: "Next"`, `maxPages: 10`), tự dừng khi nút `Next` biến mất hoặc bị `disabled`, và trả mảng dữ liệu đã khử trùng trong **1 bước duy nhất**.

### 4. Hậu xử lý câu trả lời / chế độ đầu ra có cấu trúc cho model nhỏ (`Haiku` / `Hydrogen`) trong Skill & Benchmark
- `Haiku 5.5` chỉ tốn `\$0,0204` cho cả 3 bài nhưng hay thêm lời dẫn `"Final answer: "` trước chuỗi JSON cuối. Bổ sung quy tắc rõ trong `SKILL.md` và tuỳ chọn `format: "table_json"` trong `extract_clean_text` để model nhỏ trả thẳng JSON sạch không cần tự gõ lại 37 dòng bằng output token (vừa tránh lỗi cú pháp, vừa giảm một nửa thời gian sinh token của model!).


---

## Phần C — Cập nhật sau phát hành `v0.7.3` (25/11/2026 14:38)

### Kết quả đo lại E2E trên `v0.7.3` (0 lỗi tool, 0 retry trên 6/6 bài `Sonnet` + `Haiku`)
- **Sonnet 5.5:** `3/3` strict pass — **`17` turns** (`-26,1%` so với `23`), **`14` MCP calls** (`-17,6%`), **`56,45s`** (`-30,7%`), **`$0,2101`** (`-10,4%`).
- **Haiku 5.5:** `2/3` strict / `3/3` dữ liệu thật — **`18` turns** (`-40,0%` so với `30`), **`15` MCP calls** (`-37,5%`), **`61,57s`** (`-39,7%`), **`$0,0147`** (`-27,9%`).
- Toàn bộ 6 lỗi ở Phần A + `tabs_batch(returnSnapshot: true)` + `auto-article` trang biên nhận đã xử lý và phát hành trên `npm` (`0.7.3`, commit `6100d67`, `790` pass / `0` fail, `3.292` schema tokens).

### 4 điểm nhỏ ghi nhận thêm cho `v0.7.4`
1. **Model nhỏ (`Haiku`) tự rút gọn mảng JSON 37 dòng (`[..., ...]`):** Giải quyết triệt để bằng `collect` phân trang (`nextText`) + `extract_clean_text(format: "table_json")` để trả mảng JSON chuẩn mà model không cần tự gõ lại.
2. **Thông báo sớm khi Chrome 136+/144+ treo hộp thoại `Allow remote debugging`:** Hiện `--mode auto` chờ đủ 45s rồi mới rớt sang `launch` (`"degraded": "headless-fallback"`). Nên báo sớm tín hiệu `cdpPendingApproval` để user biết bấm Allow ngay.
3. **Tinh chỉnh `possibleSubmit` trên `act_fast`:** Trên `dev.to`, bấm nút `Reply` (chỉ mở form trả lời qua XHR `POST`) vẫn gắn `possibleSubmit: true` — có thể bỏ qua tín hiệu khi nút bấm thuộc nhóm mở editor/form (`Reply`, `Edit`).
4. **Chuẩn hoá `LF` xuyên nền tảng Windows/CI:** Thêm file `.gitattributes` (`* text=auto eol=lf`) để loại bỏ cảnh báo `LF will be replaced by CRLF` khi commit trên Windows.

- (10/12) smart_fill_form: `{ keys: "privacy policy", check: true }` on a checkbox returns `skipped: not-found`; `{ check: "I agree to the privacy policy" }` works. `keys` + `check: true` should target the checkbox by its label.
- (10/12, from 1,356 community complaints) Export a successful run as a plain Playwright script that replays without a model ("agent rediscovers the same 6 clicks every run"). And a short failure report from `--trace` (failed step, URL, last screenshot) so a person can see what broke without reading 60 tool calls.
