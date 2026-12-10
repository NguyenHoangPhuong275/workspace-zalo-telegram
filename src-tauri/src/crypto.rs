use aes_gcm::aead::{Aead, KeyInit, OsRng, rand_core::RngCore};
use aes_gcm::{Aes256Gcm, Key, Nonce};

#[cfg(feature = "protected")]
mod protected_assets {
    include!("../gen/protected/keys.rs");
    pub const ENGINE_CIPHERTEXT: &[u8] = include_bytes!("../gen/protected/engine.enc");
    pub const BRIDGE_CIPHERTEXT: &[u8] = include_bytes!("../gen/protected/telegram_bridge.enc");
}

/// Reconstructs a 256-bit key in memory from two XOR-split shares so the raw key
/// never appears as a contiguous byte slice in compiled binary sections.
pub fn reconstruct_key(share_a: &[u8; 32], share_b: &[u8; 32]) -> [u8; 32] {
    let mut key = [0u8; 32];
    for i in 0..32 {
        key[i] = share_a[i] ^ share_b[i];
    }
    key
}

/// Decrypts an AES-256-GCM authenticated ciphertext (ciphertext || 16-byte tag).
pub fn decrypt_aes256_gcm(
    key_bytes: &[u8; 32],
    nonce_bytes: &[u8; 12],
    ciphertext: &[u8],
) -> Result<Vec<u8>, String> {
    let key = Key::<Aes256Gcm>::from_slice(key_bytes);
    let cipher = Aes256Gcm::new(key);
    let nonce = Nonce::from_slice(nonce_bytes);
    cipher
        .decrypt(nonce, ciphertext)
        .map_err(|_| "Giải mã tài nguyên bảo vệ thất bại (dữ liệu bị hỏng hoặc sai khóa).".to_string())
}

/// Overwrites sensitive plaintext buffers with zeros using volatile writes so the
/// compiler cannot optimize away cleanup.
pub fn zeroize_bytes(buf: &mut [u8]) {
    for b in buf.iter_mut() {
        unsafe {
            std::ptr::write_volatile(b, 0);
        }
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

/// Constant-time byte comparison for one-time IPC bootstrap token verification.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Generates a cryptographically random 256-bit one-time token encoded as 64 lowercase hex chars.
pub fn generate_hex_token_32() -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut raw = [0u8; 32];
    OsRng.fill_bytes(&mut raw);
    let mut out = String::with_capacity(64);
    for byte in raw {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    zeroize_bytes(&mut raw);
    out
}

/// Returns the Telegram WebA protocol bridge script.
/// In `protected` builds, decrypts the build-time AES-256-GCM ciphertext in memory.
pub fn load_telegram_bridge_script() -> Result<String, String> {
    #[cfg(feature = "protected")]
    {
        let mut key = reconstruct_key(
            &protected_assets::BRIDGE_KEY_A,
            &protected_assets::BRIDGE_KEY_B,
        );
        let res = decrypt_aes256_gcm(
            &key,
            &protected_assets::BRIDGE_NONCE,
            protected_assets::BRIDGE_CIPHERTEXT,
        );
        zeroize_bytes(&mut key);
        let bytes = res?;
        String::from_utf8(bytes)
            .map_err(|e| format!("Nội dung Telegram bridge giải mã không hợp lệ: {e}"))
    }
    #[cfg(not(feature = "protected"))]
    {
        Ok(include_str!("telegram_bridge.js").to_owned())
    }
}

/// Returns the decrypted embedded sidecar engine bundle bytes when compiled with `--features protected`.
/// Returns `Ok(None)` in standard development/test builds.
pub fn load_embedded_engine_bundle() -> Result<Option<Vec<u8>>, String> {
    #[cfg(feature = "protected")]
    {
        let mut key = reconstruct_key(
            &protected_assets::ENGINE_KEY_A,
            &protected_assets::ENGINE_KEY_B,
        );
        let res = decrypt_aes256_gcm(
            &key,
            &protected_assets::ENGINE_NONCE,
            protected_assets::ENGINE_CIPHERTEXT,
        );
        zeroize_bytes(&mut key);
        res.map(Some)
    }
    #[cfg(not(feature = "protected"))]
    {
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aes256_gcm_roundtrip_and_tamper_rejection() {
        let share_a = [0x3Au8; 32];
        let share_b = [0xC5u8; 32];
        let key_bytes = reconstruct_key(&share_a, &share_b);
        assert_eq!(key_bytes, [0xFFu8; 32]);

        let nonce_bytes = [0x11u8; 12];
        let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key_bytes));
        let plaintext = b"ztchat protected payload test";
        let mut ct = cipher
            .encrypt(Nonce::from_slice(&nonce_bytes), plaintext.as_ref())
            .expect("encrypt should succeed");

        let decrypted = decrypt_aes256_gcm(&key_bytes, &nonce_bytes, &ct)
            .expect("decrypt should succeed");
        assert_eq!(decrypted, plaintext);

        // Flip 1 bit in ciphertext and verify GCM auth tag rejects tampering
        ct[0] ^= 0x01;
        assert!(decrypt_aes256_gcm(&key_bytes, &nonce_bytes, &ct).is_err());

        // Verify zeroize overwrites buffer
        let mut secret = decrypted;
        zeroize_bytes(&mut secret);
        assert!(secret.iter().all(|&b| b == 0));
    }

    #[test]
    fn constant_time_eq_and_random_tokens_work() {
        assert!(constant_time_eq(b"abc123", b"abc123"));
        assert!(!constant_time_eq(b"abc123", b"abc124"));
        assert!(!constant_time_eq(b"abc123", b"abc12"));

        let t1 = generate_hex_token_32();
        let t2 = generate_hex_token_32();
        assert_eq!(t1.len(), 64);
        assert_eq!(t2.len(), 64);
        assert_ne!(t1, t2);
        assert!(t1.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
    }
}
