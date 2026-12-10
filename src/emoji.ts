export const QUICK_REACTIONS = ["❤️", "👍", "😂", "😮", "😢", "🔥"] as const;

export interface EmojiCategory {
  id: string;
  label: string;
  icon: string;
  items: string[];
}

export const EMOJI_CATEGORIES: EmojiCategory[] = [
  {
    id: "recent",
    label: "Thường dùng",
    icon: "⭐",
    items: [
      "❤️", "👍", "😂", "🥰", "😍", "🔥", "🎉", "🙏",
      "😭", "😅", "😊", "😉", "😎", "🤔", "😮", "👏",
      "👌", "💯", "✅", "⚡", "🚀", "💰", "📌", "🤝",
    ],
  },
  {
    id: "faces",
    label: "Cảm xúc",
    icon: "😀",
    items: [
      "😀", "😃", "😄", "😁", "😆", "😅", "🤣", "😂",
      "🙂", "🙃", "😉", "😊", "😇", "🥰", "😍", "🤩",
      "😘", "😗", "😋", "😛", "😜", "🤪", "😝", "🤑",
      "🤗", "🤭", "🤫", "🤔", "🤐", "🤨", "😐", "😑",
      "😏", "😒", "🙄", "😬", "😌", "😔", "😪", "😴",
      "😷", "🤒", "🤕", "🤢", "🤮", "🥵", "🥶", "🥴",
      "😵", "🤯", "🤠", "🥳", "😎", "🤓", "🧐", "😕",
      "😟", "🙁", "😮", "😯", "😲", "😳", "🥺", "😢",
      "😭", "😤", "😠", "😡", "🤬", "😱", "😨", "😰",
    ],
  },
  {
    id: "gestures",
    label: "Cử chỉ",
    icon: "👋",
    items: [
      "👋", "🤚", "🖐️", "✋", "🖖", "👌", "🤌", "🤏",
      "✌️", "🤞", "🤟", "🤘", "🤙", "👈", "👉", "👆",
      "👇", "☝️", "👍", "👎", "✊", "👊", "🤛", "🤜",
      "👏", "🙌", "🫶", "👐", "🤲", "🤝", "🙏", "💪",
    ],
  },
  {
    id: "hearts",
    label: "Trái tim & Biểu tượng",
    icon: "❤️",
    items: [
      "❤️", "🧡", "💛", "💚", "💙", "💜", "🖤", "🤍",
      "🤎", "💔", "❤️‍🔥", "💕", "💞", "💓", "💗", "💖",
      "💘", "💝", "✨", "⭐", "🌟", "💫", "🔥", "💥",
      "💯", "💢", "💬", "💭", "✅", "❌", "⚠️", "❗",
    ],
  },
  {
    id: "work",
    label: "Công việc & Đồ vật",
    icon: "💼",
    items: [
      "💼", "💻", "📱", "⌨️", "🖥️", "📞", "📧", "📩",
      "📎", "📌", "📍", "📝", "📅", "📆", "📊", "📈",
      "📉", "🗂️", "📁", "🔒", "🔓", "🔑", "🛠️", "⚙️",
      "📦", "🚚", "💳", "💵", "💰", "🎁", "🏆", "🎯",
    ],
  },
];

// Native Telegram / Zalo 7-color deterministic peer palette (gradients for avatars + bright inks for sender names)
const PEER_PALETTE = [
  { bg: "linear-gradient(135deg, #ff7b72 0%, #d93f3b 100%)", text: "#ff8a80" },
  { bg: "linear-gradient(135deg, #ffb74d 0%, #e67e22 100%)", text: "#ffb74d" },
  { bg: "linear-gradient(135deg, #ba68c8 0%, #8e24aa 100%)", text: "#ce93d8" },
  { bg: "linear-gradient(135deg, #66bb6a 0%, #2e7d32 100%)", text: "#81c784" },
  { bg: "linear-gradient(135deg, #26c6da 0%, #00838f 100%)", text: "#4dd0e1" },
  { bg: "linear-gradient(135deg, #42a5f5 0%, #1565c0 100%)", text: "#64b5f6" },
  { bg: "linear-gradient(135deg, #ec407a 0%, #ad1457 100%)", text: "#f48fb1" },
];

export function peerPalette(seed: string): { bg: string; text: string } {
  let hash = 0;
  const s = String(seed || "x");
  for (let i = 0; i < s.length; i++) {
    hash = (hash * 31 + s.charCodeAt(i)) | 0;
  }
  const idx = Math.abs(hash) % PEER_PALETTE.length;
  return PEER_PALETTE[idx];
}
