import { ICONS } from "../icons";
import { accountById, state } from "../state";
import { escapeHtml } from "../utils";
import { renderAvatarHtml } from "./avatar";

const LIGHTBOX_TIME_FMT = new Intl.DateTimeFormat("vi-VN", {
  hour: "2-digit",
  minute: "2-digit",
  day: "2-digit",
  month: "2-digit",
  hour12: false,
});

function renderBotAlertModal(): string {
  if (!state.botAlert) return "";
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

function renderForwardModal(): string {
  const fm = state.forwardModal;
  const q = fm.search.trim().toLowerCase();
  const candidates = state.conversations
    .filter((c) => {
      if (c.canSend === false) return false;
      if (!q) return true;
      return c.title.toLowerCase().includes(q) || (c.username || "").toLowerCase().includes(q);
    })
    .slice(0, 60);
  const selSet = new Set(fm.selectedConvIds);

  return `
    <div class="modal-scrim" id="forward-scrim">
      <div class="modal-card forward-modal-card" role="dialog" aria-modal="true" aria-label="Chuyển tiếp tin nhắn">
        <div class="modal-header">
          <span class="modal-title">Chuyển tiếp tin nhắn (${fm.selectedConvIds.length})</span>
          <button class="icon-btn" data-action="close-forward" title="Đóng">${ICONS.close}</button>
        </div>
        <div class="modal-body">
          ${fm.text ? `<div class="forward-preview-box">${escapeHtml(fm.text.slice(0, 180))}</div>` : ""}
          <input
            id="forward-search-input"
            class="field-input"
            type="text"
            placeholder="Tìm hội thoại Zalo hoặc Telegram để chuyển tiếp..."
            value="${escapeHtml(fm.search)}"
          />
          <div class="forward-list">
            ${candidates
              .map((c) => {
                const acc = accountById(c.accountId);
                const checked = selSet.has(c.id);
                return `
                  <button class="forward-item ${checked ? "selected" : ""}" data-action="toggle-forward-target" data-conv-id="${escapeHtml(c.id)}">
                    ${renderAvatarHtml(c.title, c.avatar, c.platform, { size: "sm", seed: c.peerId })}
                    <div class="forward-item-meta">
                      <div class="forward-item-title">${escapeHtml(c.title)}</div>
                      <div class="forward-item-sub">${c.platform === "zalo" ? "Zalo" : "Telegram"}${acc ? ` · ${escapeHtml(acc.label)}` : ""}</div>
                    </div>
                    <span class="forward-check">${checked ? ICONS.check : ""}</span>
                  </button>
                `;
              })
              .join("")}
          </div>
          <button
            class="btn-primary accent-telegram"
            data-action="confirm-forward"
            ${fm.selectedConvIds.length === 0 || fm.sending ? "disabled" : ""}
          >
            ${fm.sending ? "Đang chuyển tiếp..." : `Chuyển tiếp tới ${fm.selectedConvIds.length} hội thoại`}
          </button>
        </div>
      </div>
    </div>
  `;
}

function renderNewChatModal(): string {
  const nm = state.newChatModal;
  return `
    <div class="modal-scrim" id="new-chat-scrim">
      <div class="modal-card new-chat-card" role="dialog" aria-modal="true" aria-label="Bắt đầu hội thoại mới">
        <div class="modal-header">
          <span class="modal-title">Bắt đầu trò chuyện mới</span>
          <button class="icon-btn" data-action="close-new-chat" title="Đóng">${ICONS.close}</button>
        </div>
        <div class="modal-body">
          <div class="method-tabs">
            <button class="method-tab ${nm.platform === "telegram" ? "active" : ""}" data-action="set-new-chat-platform" data-platform="telegram">Telegram (@username)</button>
            <button class="method-tab ${nm.platform === "zalo" ? "active" : ""}" data-action="set-new-chat-platform" data-platform="zalo">Zalo (Số điện thoại)</button>
          </div>
          <div class="field-group">
            <label class="field-label">${nm.platform === "telegram" ? "Username hoặc liên kết t.me" : "Số điện thoại Zalo"}</label>
            <input
              id="new-chat-query-input"
              class="field-input"
              type="text"
              placeholder="${nm.platform === "telegram" ? "VD: @BotFather hoặc t.me/nokia241186bot" : "VD: 0912345678"}"
              value="${escapeHtml(nm.query)}"
            />
          </div>
          ${nm.error ? `<div class="notice-box error">${escapeHtml(nm.error)}</div>` : ""}
          <button class="btn-primary ${nm.platform === "zalo" ? "accent-zalo" : "accent-telegram"}" data-action="submit-new-chat" ${nm.busy ? "disabled" : ""}>
            ${nm.busy ? "Đang tìm kiếm..." : "Tìm & Mở cuộc trò chuyện"}
          </button>
        </div>
      </div>
    </div>
  `;
}

function renderAddAccountModal(): string {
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

export function renderModalHtml(): string {
  if (state.botAlert) return renderBotAlertModal();
  if (state.forwardModal.open) return renderForwardModal();
  if (state.newChatModal.open) return renderNewChatModal();
  if (!state.modal.open) return "";
  return renderAddAccountModal();
}

export function renderLightboxHtml(): string {
  const lb = state.lightbox;
  if (!lb.open || lb.items.length === 0) return "";
  const idx = Math.max(0, Math.min(lb.index, lb.items.length - 1));
  const cur = lb.items[idx];
  const src = cur.fullUrl || cur.url;
  const isHd = Boolean(cur.fullUrl && cur.fullUrl !== cur.url) || src.includes("/mhd_");
  const zoomPct = Math.round(lb.zoom * 100);
  const canPrev = idx > 0;
  const canNext = idx < lb.items.length - 1;
  const timeStr = cur.timestamp ? LIGHTBOX_TIME_FMT.format(cur.timestamp) : "";
  const dimText =
    lb.naturalWidth > 0 && lb.naturalHeight > 0 ? `${lb.naturalWidth}×${lb.naturalHeight}` : "";

  return `
    <div class="lightbox-scrim" id="lightbox-scrim">
      <div class="lightbox-topbar">
        <div class="lightbox-meta">
          <span class="lightbox-sender">${escapeHtml(cur.senderName || "Ảnh")}</span>
          ${timeStr ? `<span class="lightbox-time">${escapeHtml(timeStr)}</span>` : ""}
          ${lb.items.length > 1 ? `<span class="lightbox-counter">${idx + 1} / ${lb.items.length}</span>` : ""}
          ${
            lb.loadingHd
              ? `<span class="lightbox-hd-badge loading">Đang tải ảnh gốc HD...</span>`
              : isHd
                ? `<span class="lightbox-hd-badge ready">HD${dimText ? ` · ${dimText}` : ""}</span>`
                : dimText
                  ? `<span class="lightbox-hd-badge">${dimText}</span>`
                  : ""
          }
        </div>
        <div class="lightbox-controls">
          <button class="lb-tool-btn" data-action="lb-zoom-out" title="Thu nhỏ (-)">${ICONS.zoomOut}</button>
          <button class="lb-zoom-pill" data-action="lb-zoom-reset" title="Vừa màn hình / 100%">${zoomPct}%</button>
          <button class="lb-tool-btn" data-action="lb-zoom-in" title="Phóng to (+)">${ICONS.zoomIn}</button>
          <button class="lb-tool-btn" data-action="lb-rotate" title="Xoay 90°">${ICONS.rotateCw}</button>
          <button class="lb-tool-btn" data-action="lb-download" title="Lưu ảnh về máy">${ICONS.download}</button>
          <button class="lb-tool-btn close" data-action="close-lightbox" title="Đóng (Esc)">${ICONS.close}</button>
        </div>
      </div>

      <div class="lightbox-stage ${lb.zoom > 1 ? "pannable" : ""}" id="lightbox-stage">
        ${
          canPrev
            ? `<button class="lb-nav-btn prev" data-action="lb-prev" title="Ảnh trước (←)">${ICONS.chevronLeft}</button>`
            : ""
        }
        <img
          id="lightbox-img"
          class="lightbox-img"
          src="${escapeHtml(src)}"
          alt="Xem ảnh"
          draggable="false"
          style="transform: translate3d(${lb.panX}px, ${lb.panY}px, 0) scale(${lb.zoom}) rotate(${lb.rotation}deg);"
        />
        ${
          canNext
            ? `<button class="lb-nav-btn next" data-action="lb-next" title="Ảnh tiếp theo (→)">${ICONS.chevronRight}</button>`
            : ""
        }
      </div>

      ${
        cur.caption && cur.caption !== "[Ảnh]"
          ? `<div class="lightbox-caption">${escapeHtml(cur.caption)}</div>`
          : ""
      }
    </div>
  `;
}
