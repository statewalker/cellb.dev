// cellb.dev's look, taken over from the Astro site it replaced: shadcn/ui-style tokens in violet
// (≈292°) with a magenta accent, Inter and JetBrains Mono, the CellB mark, a top bar with the main
// links, dark code blocks, a grid hero with a gradient headline, a footer in columns. It reads no
// content.
import { createRequire } from "node:module";
import type { StarlightPlugin } from "@astrojs/starlight/types";

const here = (path: string) => new URL(path, import.meta.url).pathname;
// The fonts' stylesheets, from the site's own packages (site/package.json).
const font = createRequire(import.meta.url);

export default function cellb(): StarlightPlugin {
  return {
    name: "cellb-design",
    hooks: {
      "config:setup"({ config, updateConfig }) {
        updateConfig({
          customCss: [
            ...(config.customCss ?? []),
            font.resolve("@fontsource-variable/inter"),
            font.resolve("@fontsource-variable/jetbrains-mono"),
            here("./theme.css"),
          ],
          components: {
            SiteTitle: here("./components/SiteTitle.astro"),
            Hero: here("./components/Hero.astro"),
            Footer: here("./components/Footer.astro"),
            ...config.components,
          },
          expressiveCode: {
            themes: ["github-dark-dimmed"],
            styleOverrides: {
              borderRadius: "0.625rem",
              borderColor: "var(--cb-border)",
              codeBackground: "var(--cb-code)",
              codeFontFamily: "'JetBrains Mono Variable', ui-monospace, monospace",
              codeFontSize: "0.8125rem",
              frames: {
                editorBackground: "var(--cb-code)",
                terminalBackground: "var(--cb-code)",
                editorTabBarBackground: "var(--cb-code)",
                terminalTitlebarBackground: "var(--cb-code)",
                frameBoxShadowCssValue: "none",
              },
            },
          },
        });
      },
    },
  };
}
