export class BillingAccountChangedError extends Error {
  constructor() {
    super("Your account changed. Please try again from your current account.");
    this.name = "BillingAccountChangedError";
  }
}

type PurchasesIdentity = {
  isConfigured(): Promise<boolean>;
  configure(options: { apiKey: string; appUserID: string }): void;
  getAppUserID(): Promise<string>;
  logIn(userId: string): Promise<unknown>;
  isAnonymous(): Promise<boolean>;
  logOut(): Promise<unknown>;
};

// Identity changes and store operations share one queue: an account switch cannot
// change the SDK identity halfway through a purchase or restore.
export function createBillingClient(
  sdk: PurchasesIdentity,
  apiKey: string | null,
  authenticatedUserId: () => Promise<string | null>,
) {
  let queue: Promise<unknown> = Promise.resolve();

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  }

  async function assertUser(userId: string) {
    if (await authenticatedUserId() !== userId) {
      throw new BillingAccountChangedError();
    }
  }

  async function select(userId: string | null) {
    const configured = await sdk.isConfigured();
    if (!userId) {
      if (await authenticatedUserId() !== null) throw new BillingAccountChangedError();
      if (configured && !await sdk.isAnonymous()) await sdk.logOut();
      return;
    }
    if (!apiKey) throw new Error("Purchases are not configured for this platform.");
    await assertUser(userId);
    if (!configured) sdk.configure({ apiKey, appUserID: userId });
    else if (await sdk.getAppUserID() !== userId) await sdk.logIn(userId);
    await assertUser(userId);
  }

  return {
    async setUser(userId: string | null) {
      if (await authenticatedUserId() !== userId) throw new BillingAccountChangedError();
      return enqueue(() => select(userId));
    },
    run<T>(userId: string, operation: () => Promise<T>): Promise<T> {
      return enqueue(async () => {
        await assertUser(userId);
        await select(userId);
        const result = await operation();
        await assertUser(userId);
        return result;
      });
    },
  };
}

export function platformBillingKey(platform: string, ios?: string, android?: string) {
  if (platform === "ios" && ios?.startsWith("appl_")) return ios;
  if (platform === "android" && android?.startsWith("goog_")) return android;
  return null;
}
