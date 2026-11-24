const eventName = 'rayfin:visual';

export function visualLayoutReady() {
  window.dispatchEvent(new Event('rayfin:visual-layout'));
}

/**
 * Call after final content is present and the renderer's own async work has
 * completed. Validate the same render generation after a rendering opportunity.
 * This is an author readiness signal, not a browser paint measurement.
 */
export function visualReady(id, element, isCurrent = () => true) {
  const visible = () => isCurrent() && element.isConnected && element.checkVisibility({
    visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: true
  });
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (!visible()) return;
      const observer = new IntersectionObserver(([entry]) => {
        observer.disconnect();
        if (!entry || !visible()) return;
        const { width, height } = entry.intersectionRect;
        report(id, 'ready', entry.isIntersecting && width > 0 && height > 0);
      });
      observer.observe(element);
    });
  });
}

export function visualFailed(id) {
  report(id, 'failed');
}

export function visualDataCommitted(id) {
  report(id, 'data');
}

function report(id, state, inViewport = null) {
  window.dispatchEvent(new CustomEvent(eventName, { detail: { id, state, inViewport } }));
}
