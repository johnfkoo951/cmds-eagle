import tseslint from "typescript-eslint";
import obsidianmd from "eslint-plugin-obsidianmd";

export default [
  ...obsidianmd.configs.recommended,
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { project: "./tsconfig.json" },
    },
    rules: {
      "obsidianmd/sample-names": "off",
      "obsidianmd/ui/sentence-case": ["error", {
        ignoreWords: ["Eagle", "CMDS", "CMDSPACE", "Excalidraw", "ImgHippo", "Cloudflare", "WebDAV", "Amazon", "AWS", "S3", "R2", "URLs", "IDs", "API", "NAS", "Windows", "Linux", "macOS", "Markdown", "KB", "Synology", "Nextcloud", "ownCloud", "Worker", "Z"],
        // Machine-readable examples, not English sentences.
        ignoreRegex: ["^https?://", "^(attachments/eagle|us-east-1|my-bucket|your-api-key-here|cli-eagle:, r2:)$"],
      }],
    },
  },
];
