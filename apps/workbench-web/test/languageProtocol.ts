export {};

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    verifyWorkbenchLanguage(): Promise<void>;
  }
}
