import { useAppBridge } from "@shopify/app-bridge-react";
import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { Banner, Layout, Page } from "@shopify/polaris";

export default function ExitIframe() {
  const app = useAppBridge();
  const { search } = useLocation();
  const [showWarning, setShowWarning] = useState(false);

  useEffect(() => {
    const redirectUri = new URLSearchParams(search).get("redirectUri");
    try {
      const url = new URL(decodeURIComponent(redirectUri));
      if (url.protocol === "https:" && (
        url.origin === location.origin || url.hostname === "admin.shopify.com" ||
        url.hostname.endsWith(".myshopify.com")
      )) {
        app.loading(true);
        window.open(url.href, "_top");
        return () => app.loading(false);
      }
    } catch {
      // Missing or malformed redirect target.
    }
    setShowWarning(true);
  }, [app, search]);

  return showWarning ? (
    <Page narrowWidth>
      <Layout>
        <Layout.Section>
          <div style={{ marginTop: "100px" }}>
            <Banner title="Redirecting outside of Shopify" tone="warning">
              Apps can only use /exitiframe to reach Shopify or the app itself.
            </Banner>
          </div>
        </Layout.Section>
      </Layout>
    </Page>
  ) : null;
}
