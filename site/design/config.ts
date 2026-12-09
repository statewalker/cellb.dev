// What cellb.dev's chrome shows around every page: the badge, the top bar's links and the
// footer's columns (as the Astro site it replaced had them). Pages never import this.
import cellb from "../../packages/cellb/package.json" with { type: "json" };

export const badge = `v${cellb.version} · on npm`;

export const header = [
  { label: "Docs", link: "/getting-started/" },
  { label: "How it works", link: "/concepts/" },
  { label: "Services", link: "/services/" },
  { label: "Compatibility", link: "/compatibility/" },
  { label: "Platform", link: "/platform/" },
  { label: "Examples & demos", link: "/examples/" },
];

export const footer: { title: string; text?: string; links?: { label: string; link: string }[] }[] =
  [
    {
      title: "Learn",
      links: [
        { label: "Getting started", link: "/getting-started/" },
        { label: "How it works", link: "/concepts/" },
        { label: "Guides", link: "/guides/browser/" },
        { label: "Services", link: "/services/" },
        { label: "Compatibility", link: "/compatibility/" },
        { label: "Platform", link: "/platform/" },
        { label: "Examples & demos", link: "/examples/" },
        { label: "Reference", link: "/reference/package/" },
        { label: "API reference", link: "/api/cellb/" },
      ],
    },
    {
      title: "Project",
      links: [
        { label: "GitHub", link: "https://github.com/statewalker/cellb.dev" },
        { label: "Known gaps", link: "/compatibility/gaps/" },
        { label: "Glossary", link: "/glossary/" },
        { label: "workerd", link: "https://github.com/cloudflare/workerd" },
      ],
    },
    { title: "Licence", text: "MIT; vendored code keeps its own" },
  ];

/** The home page's hero: the pill above the headline and its second, gradient line. */
export const hero = {
  eyebrow: "Isomorphic Durable Objects · workerd-compatible",
  subtitle: "Browser, server, cloud",
};
