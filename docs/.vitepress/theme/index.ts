import type { Theme } from "vitepress";
import DefaultTheme from "vitepress/theme";
import "./custom.css";

// hm.js 只统计首次加载的完整页面；VitePress 是 SPA，客户端路由切换需手动上报页面浏览。
export default {
  extends: DefaultTheme,
  enhanceApp({ router }) {
    router.onAfterRouteChanged = (to) => {
      if (typeof window === "undefined") {
        return;
      }
      (window as any)._hmt?.push(["_trackPageview", to]);
    };
  },
} satisfies Theme;
