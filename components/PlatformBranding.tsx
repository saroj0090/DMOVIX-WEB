
"use client";

import { useEffect } from "react";

const APP_IDENTIFIER = "DMOVIXApp/1.0";

function replaceBrand(value: string): string {
  return value.replace(/doomsplay/gi, "DMOVIX");
}

export function PlatformBranding() {
  useEffect(() => {
    // Only activate inside the official DMOVIX Android app.
    const userAgent = navigator.userAgent || "";

    if (!userAgent.includes(APP_IDENTIFIER)) {
      return;
    }

    document.documentElement.dataset.appBrand = "dmovix";

    // Update visible text without changing application logic or stored data.
    const updateTextNode = (node: Node) => {
      if (
        node.nodeType === Node.TEXT_NODE &&
        node.textContent &&
        /doomsplay/i.test(node.textContent)
      ) {
        node.textContent = replaceBrand(node.textContent);
      }
    };

    const updateElement = (element: Element) => {
      const walker = document.createTreeWalker(
        element,
        NodeFilter.SHOW_TEXT
      );

      let currentNode: Node | null;

      while ((currentNode = walker.nextNode())) {
        updateTextNode(currentNode);
      }

      // Update accessible labels and image descriptions too.
      ["aria-label", "title", "alt"].forEach((attribute) => {
        const value = element.getAttribute(attribute);

        if (value && /doomsplay/i.test(value)) {
          element.setAttribute(attribute, replaceBrand(value));
        }
      });
    };

    const updateDocumentTitle = () => {
      if (/doomsplay/i.test(document.title)) {
        document.title = replaceBrand(document.title);
      }
    };

    // Apply branding to the initial page.
    updateElement(document.body);
    updateDocumentTitle();

    // Watch for content rendered later by React and Next.js navigation.
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === "characterData") {
          updateTextNode(mutation.target);
        }

        if (mutation.type === "attributes") {
          const target = mutation.target as Element;
          const attribute = mutation.attributeName;

          if (!attribute) continue;

          const value = target.getAttribute(attribute);

          if (value && /doomsplay/i.test(value)) {
            target.setAttribute(attribute, replaceBrand(value));
          }
        }

        mutation.addedNodes.forEach((node) => {
          if (node.nodeType === Node.TEXT_NODE) {
            updateTextNode(node);
          } else if (node instanceof Element) {
            updateElement(node);
          }
        });
      }

      updateDocumentTitle();
    });

    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["aria-label", "title", "alt"],
    });

    // Next.js can update the title during client-side navigation.
    if (document.head) {
      observer.observe(document.head, {
        subtree: true,
        childList: true,
        characterData: true,
      });
    }

    return () => {
      observer.disconnect();
      delete document.documentElement.dataset.appBrand;
    };
  }, []);

  return null;
}
