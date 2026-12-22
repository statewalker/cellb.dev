// The Worker runs, its flags on (statewalker/cellb.dev#561).
export default {
  fetch() {
    const flags = Cloudflare.compatibilityFlags;
    return Response.json({
      nodejs_compat: flags.nodejs_compat,
      nodejs_compat_v2: flags.nodejs_compat_v2,
      global_navigator: flags.global_navigator,
    });
  },
};
