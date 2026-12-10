import { ICONS } from "../icons";
import { state } from "../state";
import { escapeHtml } from "../utils";

export function renderModalHtml(): string {
  if (state.botAlert) {
    return `
      <div class="modal-scrim" id="bot-alert-scrim">
        <div class="modal-card bot-alert-card" role="alertdialog" aria-modal="true">
          <div class="modal-header">
            <span class="modal-title">${escapeHtml(state.botAlert.title || "Thông báo từ Bot")}</span>
            <button class="icon-btn" data-action="close-bot-alert" title="Đóng">${ICONS.close}</button>
          </div>
          <div class="modal-body">
            <div class="bot-alert-text">${escapeHtml(state.botAlert.message)}</div>
            <button class="btn-primary accent-telegram" data-action="close-bot-alert">OK</button>
          </div>
        </div>
      </div>
    `;
  }
  if (!state.modal.open) return "";
  const m = state.modal;
  const flow = m.flow;

  let bodyInner = "";
  if (m.platform === "zalo") {
    const qrContent =
      m.zaloMethod === "qr"
        ? `
          ${
            flow
              ? `
                <div class="qr-stage">
                  ${flow.qrImage ? `<div class="qr-frame"><img src="${escapeHtml(flow.qrImage)}" alt="Zalo QR" /></div>` : ""}
                  <div class="empty-desc">${escapeHtml(flow.message || "Đang xử lý...")}</div>
                  ${
                    flow.state === "qr_expired" || flow.state === "qr_declined" || flow.state === "error"
                      ? `<button class="btn-primary accent-zalo" data-action="zalo-start-qr" ${m.busy ? "disabled" : ""}>Tạo lại mã QR</button>`
                      : ""
                  }
                </div>
              `
              : `
                <button class="btn-primary accent-zalo" id="btn-zalo-gen-qr" data-action="zalo-start-qr" ${m.busy ? "disabled" : ""}>
                  ${m.busy ? "Đang tạo mã QR..." : "Tạo mã QR đăng nhập Zalo"}
                </button>
              `
          }
          <div class="notice-box warn">
            Lưu ý kỹ thuật: Kết nối Zalo cá nhân qua giao thức không chính thức (<code>zca-js</code>). Nên kiểm thử trước với tài khoản phụ.
          </div>
        `
        : `
          <div class="field-group">
            <label class="field-label">Cookie JSON (mảng cookie từ phiên Zalo Web)</label>
            <textarea id="input-zalo-cookie" class="field-textarea" placeholder='[{"name":"zpw_sek","value":"...","domain":".zalo.me"}]'>${escapeHtml(m.zaloCookie)}</textarea>
          </div>
          <div class="field-group">
            <label class="field-label">IMEI</label>
            <input id="input-zalo-imei" class="field-input" type="text" placeholder="Nhập chuỗi IMEI phiên Zalo" value="${escapeHtml(m.zaloImei)}" />
          </div>
          <button class="btn-primary accent-zalo" data-action="zalo-submit-creds" ${m.busy ? "disabled" : ""}>
            ${m.busy ? "Đang kết nối..." : "Kết nối tài khoản Zalo"}
          </button>
        `;

    bodyInner = `
      <div class="method-tabs">
        <button class="method-tab ${m.zaloMethod === "qr" ? "active" : ""}" data-action="set-zalo-method" data-method="qr">Quét mã QR</button>
        <button class="method-tab ${m.zaloMethod === "credentials" ? "active" : ""}" data-action="set-zalo-method" data-method="credentials">Cookie + IMEI</button>
      </div>
      ${qrContent}
    `;
  } else {
    bodyInner = `
      ${
        flow
          ? `
            <div class="qr-stage">
              ${flow.qrImage ? `<div class="qr-frame"><img src="${escapeHtml(flow.qrImage)}" alt="Telegram QR" /></div>` : ""}
              <div class="empty-desc">${escapeHtml(flow.message || "Đang tạo mã QR Telegram...")}</div>
              ${
                flow.state === "error"
                  ? `<button class="btn-primary accent-telegram" data-action="tg-start-qr" ${m.busy ? "disabled" : ""}>Tạo lại mã QR</button>`
                  : ""
              }
            </div>
          `
          : `
            <button class="btn-primary accent-telegram" id="btn-tg-direct-qr" data-action="tg-start-qr" ${m.busy ? "disabled" : ""}>
              ${m.busy ? "Đang tạo mã QR..." : "Tạo mã QR đăng nhập Telegram"}
            </button>
          `
      }
      <div class="notice-box">
        Mở Telegram trên điện thoại (Cài đặt &gt; Thiết bị &gt; Liên kết thiết bị) để quét mã QR. Toàn bộ hội thoại, ảnh đại diện, thư viện nhãn dán/GIF, cảm xúc và tin nhắn realtime sẽ tự đồng bộ vào giao diện chung.
      </div>
    `;
  }

  return `
    <div class="modal-scrim" id="modal-scrim">
      <div class="modal-card" role="dialog" aria-modal="true" aria-label="Thêm tài khoản">
        <div class="modal-header">
          <span class="modal-title">Thêm tài khoản kết nối</span>
          <button class="icon-btn" data-action="close-modal" title="Đóng">${ICONS.close}</button>
        </div>
        <div class="modal-body">
          <div class="platform-selector">
            <button class="platform-tab zalo ${m.platform === "zalo" ? "active" : ""}" data-action="set-modal-platform" data-platform="zalo">
              <span class="platform-pill zalo">${ICONS.zaloMark}</span>
              <div>
                <div class="platform-tab-title">Zalo</div>
                <div class="platform-tab-sub">QR / Cookie IMEI</div>
              </div>
            </button>
            <button class="platform-tab telegram ${m.platform === "telegram" ? "active" : ""}" data-action="set-modal-platform" data-platform="telegram">
              <span class="platform-pill telegram">${ICONS.telegramMark}</span>
              <div>
                <div class="platform-tab-title">Telegram</div>
                <div class="platform-tab-sub">Quét mã QR</div>
              </div>
            </button>
          </div>

          <div class="field-group">
            <label class="field-label">Tên gợi nhớ tài khoản (tuỳ chọn)</label>
            <input id="input-account-label" class="field-input" type="text" placeholder="VD: ${m.platform === "zalo" ? "Zalo Công việc" : "Telegram Cá nhân"}" value="${escapeHtml(m.label)}" />
          </div>

          ${bodyInner}
          ${m.error ? `<div class="notice-box error">${escapeHtml(m.error)}</div>` : ""}
        </div>
      </div>
    </div>
  `;
}

export function renderLightboxHtml(): string {
  if (!state.lightboxUrl) return "";
  return `
    <div class="lightbox-scrim" id="lightbox-scrim">
      <div class="lightbox-inner">
        <img class="lightbox-img" src="${escapeHtml(state.lightboxUrl)}" alt="Xem ảnh" />
        <div class="lightbox-bar">
          <button class="btn-secondary" data-action="close-lightbox">${ICONS.close}<span>Đóng (Esc)</span></button>
        </div>
      </div>
    </div>
  `;
}
