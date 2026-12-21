const LOGOUT_WINDOW_MS = 30_000;

export class QuitGuard {
  #workspace;
  #ask;
  #onStopping;
  #onKeepOpen;
  #quit;
  #log;
  #platform;
  #logoutWindow;
  #question = null;
  #isQuitting = false;
  #isReady = false;
  #isLoggingOut = false;
  #skipsQuestion = false;

  constructor({ workspace, ask, onStopping, onKeepOpen, quit, log, platform = process.platform, logoutWindow = LOGOUT_WINDOW_MS }) {
    this.#workspace = workspace;
    this.#ask = ask;
    this.#onStopping = onStopping;
    this.#onKeepOpen = onKeepOpen;
    this.#quit = quit;
    this.#log = log;
    this.#platform = platform;
    this.#logoutWindow = logoutWindow;
  }

  systemShutdown() {
    this.#isLoggingOut = true;
    setTimeout(() => {
      this.#isLoggingOut = false;
    }, this.#logoutWindow).unref?.();
  }

  skipQuestion() {
    this.#skipsQuestion = true;
  }

  allows() {
    if (this.#isReady) return true;
    if (this.#mustCloseAtOnce()) {
      this.#closeAtOnce();
      return true;
    }
    if (this.#isDecided()) this.#question?.abort();
    void this.#quitSafely();
    return false;
  }

  #isDecided() {
    return this.#isLoggingOut || this.#skipsQuestion;
  }

  #mustCloseAtOnce() {
    return (this.#isLoggingOut && this.#platform === 'darwin') || (!this.#isQuitting && this.#workspace.isIdle);
  }

  #closeAtOnce() {
    this.#isReady = true;
    this.#question?.abort();
    try {
      this.#workspace.shutdownNow();
    } catch (error) {
      this.#log(`Closing the workspace failed: ${error.stack}`);
    }
  }

  async #confirmed() {
    const detail = this.#isDecided() ? null : this.#workspace.quitQuestion();
    if (!detail) return true;
    this.#question = new AbortController();
    try {
      const accepted = await this.#ask(detail, this.#question.signal);
      return accepted || this.#isDecided();
    } finally {
      this.#question = null;
    }
  }

  async #quitSafely() {
    if (this.#isQuitting) return;
    this.#isQuitting = true;
    try {
      if (!(await this.#confirmed())) {
        this.#onKeepOpen();
        return;
      }
      if (this.#isReady) return;
      this.#onStopping();
      const result = await this.#workspace.shutdown();
      for (const failure of result?.failed ?? []) this.#log(failure.message);
      this.#isReady = true;
    } catch (error) {
      this.#log(`Closing the workspace failed: ${error.stack}`);
      this.#isReady = true;
    } finally {
      this.#isQuitting = false;
    }
    this.#quit();
  }
}
