import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAesGcmCipher } from "../../../src/adapters/crypto/aes-gcm-cipher";
import { parseKeyRing } from "../../../src/adapters/crypto/key-ring";
import {
  aiConnectionAad,
  createD1UserAiConnectTokenRepo,
  createD1UserAiConnectionRepo,
} from "../../../src/adapters/d1/user-ai-connection-repo";

const TEST_KEYRING = JSON.stringify({
  active: 1,
  keys: { "1": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
});

describe("D1 user_ai_connections (AES-GCM + AAD) and one-time tokens", () => {
  const cipher = createAesGcmCipher(parseKeyRing(TEST_KEYRING));

  it("encrypts credentials with AAD `ai_connections|{telegramUserId}|credentials` and decrypts round-trip", async () => {
    const repo = createD1UserAiConnectionRepo(env.DB, cipher);
    const userId = 41001;
    const creds = {
      accountId: "0123456789abcdef0123456789abcdef",
      apiToken: "cf_secret_user_token_1234567890",
    };

    await repo.saveCredentials(userId, creds, 1000);
    expect(await repo.hasConnection(userId)).toBe(true);
    expect(await repo.getCredentials(userId)).toEqual(creds);

    // Raw D1 blob must NOT contain plaintext accountId or apiToken.
    const rawRow = await env.DB.prepare(
      "SELECT credentials, key_version FROM user_ai_connections WHERE telegram_user_id = ?",
    )
      .bind(userId)
      .first<{ credentials: ArrayBuffer; key_version: number }>();
    expect(rawRow).not.toBeNull();
    const rawBytes = new Uint8Array(rawRow!.credentials);
    const rawText = new TextDecoder().decode(rawBytes);
    expect(rawText).not.toContain(creds.accountId);
    expect(rawText).not.toContain(creds.apiToken);

    // Decrypting with the exact AAD succeeds; copying ciphertext to another user fails AAD check.
    const decrypted = await cipher.decrypt(rawBytes, rawRow!.key_version, aiConnectionAad(userId));
    expect(JSON.parse(decrypted)).toEqual(creds);

    const otherUserId = 41002;
    await env.DB.prepare(
      "INSERT OR REPLACE INTO user_ai_connections (telegram_user_id, credentials, key_version, updated_at) VALUES (?, ?, ?, ?)",
    )
      .bind(otherUserId, rawRow!.credentials, rawRow!.key_version, 1000)
      .run();
    // Wrong AAD => returns null (isolated, never leaks plaintext).
    expect(await repo.getCredentials(otherUserId)).toBeNull();
  });

  it("deletes credentials immediately on disconnect", async () => {
    const repo = createD1UserAiConnectionRepo(env.DB, cipher);
    const userId = 41003;
    await repo.saveCredentials(
      userId,
      { accountId: "abcdef0123456789abcdef0123456789", apiToken: "cf_token_delete_me_999" },
      1000,
    );
    expect(await repo.hasConnection(userId)).toBe(true);

    await repo.deleteCredentials(userId);
    expect(await repo.hasConnection(userId)).toBe(false);
    expect(await repo.getCredentials(userId)).toBeNull();
  });

  it("enforces one-time consumption and expiry on connect tokens", async () => {
    const tokenRepo = createD1UserAiConnectTokenRepo(env.DB);
    const userId = 41004;

    await tokenRepo.create(userId, "hash-valid-1", 2000, 1000);
    expect(await tokenRepo.isValid("hash-valid-1", 1500)).toBe(true);
    // Expired check
    expect(await tokenRepo.isValid("hash-valid-1", 2001)).toBe(false);
    expect(await tokenRepo.consume("hash-valid-1", 2001)).toBeNull();

    // First consume succeeds
    expect(await tokenRepo.consume("hash-valid-1", 1500)).toBe(userId);
    // Replay fails
    expect(await tokenRepo.isValid("hash-valid-1", 1501)).toBe(false);
    expect(await tokenRepo.consume("hash-valid-1", 1501)).toBeNull();
  });
});
