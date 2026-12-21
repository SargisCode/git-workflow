const NO_KEYRING = 'No keyring is available, so secrets could only be stored without real protection. Install and unlock GNOME Keyring or KWallet. Secrets are never saved as plain text.';

export function createCipher(safeStorage, platform = process.platform) {
  const protectedBackend = () => platform !== 'linux' || !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend());
  return {
    status: async () => {
      if (!protectedBackend()) return { available: false, reason: NO_KEYRING };
      return { available: await safeStorage.isAsyncEncryptionAvailable(), reason: null };
    },
    encrypt: async (value) => (await safeStorage.encryptStringAsync(value)).toString('base64'),
    decrypt: async (value) => (await safeStorage.decryptStringAsync(Buffer.from(value, 'base64'))).result,
  };
}
