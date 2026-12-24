/**
 * Minimal overridable base stylesheet for full/custom HTML views (adapted from T3 Code's htmlRender).
 * Leaves layout and visual design up to the page while
 * inheriting the app's background, text color, typography, focus outlines, and image zoom cursor.
 */
export const HTML_BASE_CSS =
  "html{box-sizing:border-box;overflow:hidden;padding-block:8px;background:transparent;color:var(--foreground);font-family:var(--font-sans);font-size:var(--rc-text-size-body,14px);line-height:1.5;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;scrollbar-width:none}" +
  "html::-webkit-scrollbar{display:none}body{margin:0;background:transparent}code,kbd,pre,samp{font-family:var(--font-mono)}" +
  "@layer rc-report {" +
  "pre,table{max-width:100%;overflow-x:auto}table{display:block;width:fit-content}" +
  "body > :where(h1,h2,h3){font-weight:600;line-height:1.3;margin-block:1em .375em}" +
  "body > h1{font-size:var(--rc-text-size-heading)}body > h2{font-size:var(--rc-text-size-title)}body > h3{font-size:inherit}" +
  "body > :where(h1,h2,h3):first-child,body > :where(h1,h2,h3) + p{margin-block-start:0}" +
  "body > p{margin-block-end:.625em}}" +
  "::selection{background:var(--rc-knob);color:var(--rc-knob-fg);text-shadow:none}" +
  ":focus{outline:none}:root[data-keyboard-nav] :focus-visible{outline:2px solid var(--ring);outline-offset:-2px}" +
  ":where(img:not(a[href] img,button img)){cursor:zoom-in}";

export const DROPDOWN = 'select:not([multiple]):is(:not([size]), [size="1"]):not([role="listbox"])';

export const CONTROL_SCRIPT = `
  const controlsIn = (roots, selector) => {
    const controls = new Set();
    for (const root of roots) {
      if (root !== document && root.matches(selector)) controls.add(root);
      for (const el of root.querySelectorAll(selector)) controls.add(el);
    }
    return controls;
  };
  const spaceControls = (roots) => {
    const field = ":is(button,select,input:not([type=hidden],[type=checkbox],[type=radio],[type=range],[type=color],[type=image]))";
    const item = ":is(label," + field + ")";
    const labeled = item + " ~ label > " + field;
    for (const control of controlsIn(roots, item + " ~ " + field + "," + labeled)) {
      const el = control.matches(labeled) ? control.parentElement : control;
      const inline = getComputedStyle(el).display.startsWith("inline") && getComputedStyle(control).display === "inline-block";
      control.toggleAttribute("data-rc-inline", inline);
    }
  };
  window.addEventListener("resize", () => spaceControls([document]));
  const normalizeControls = (roots) => {
    spaceControls(roots);
    const dropdowns = controlsIn(roots, '${DROPDOWN}');
    for (const select of dropdowns) select.toggleAttribute("data-rc-chevron", true);
    for (const select of dropdowns) {
      const css = getComputedStyle(select);
      if (css.appearance !== "none" || !css.backgroundImage.includes("data:image/svg+xml,%3Csvg") ||
          parseFloat(css.paddingInlineEnd) < 26) select.removeAttribute("data-rc-chevron");
    }
    for (const summary of controlsIn(roots, "details > summary")) {
      const before = getComputedStyle(summary, "::before").content;
      const after = getComputedStyle(summary, "::after").content;
      summary.toggleAttribute("data-rc-own-marker", before !== '""' || (!!after && after !== "none" && after !== "normal"));
    }
  };
  const observeControls = () => {
    new MutationObserver((records) => {
      const roots = new Set();
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeType === 1 && node.isConnected) roots.add(node);
        }
      }
      if (roots.size) normalizeControls(roots);
    }).observe(document.body, { childList: true, subtree: true });
  };
`;

/**
 * Contained `scrollIntoView` (adapted from T3 Code) so interactive controls inside an inline
 * frame scroll only within the frame and never hijack the chat transcript's scroll position.
 */
export const CONTAINED_SCROLL_INTO_VIEW = `Element.prototype.scrollIntoView=function(v){var o=v!==null&&(typeof v==="object"||typeof v==="function")?v:{block:v===undefined||v===null||v?"start":"end"},B=o.block||"start",I=o.inline||"nearest",H=o.behavior||"auto",m=function(z){return parseFloat(z)||0;},g=getComputedStyle(this),r=this.getBoundingClientRect(),t=r.top-m(g.scrollMarginTop),b=r.bottom+m(g.scrollMarginBottom),l=r.left-m(g.scrollMarginLeft),R=r.right+m(g.scrollMarginRight),x=0,y=0,e=this,f=g.position==="fixed",d=function(a,z,lo,hi,k){var L=z-a>hi-lo;return k==="start"?a-lo:k==="end"?z-hi:k==="center"?(a+z-lo-hi)/2:a<lo&&z>hi?0:a<lo?L?z-hi:a-lo:z>hi?L?a-lo:z-hi:0;},w=function(top,left,c,s,go){var p=function(n){return m(s["scrollPadding"+n]);},n=s.direction==="rtl"?c.clientWidth-c.scrollWidth:0,dy=d(t-y,b-y,top+p("Top"),top+c.clientHeight-p("Bottom"),B),dx=d(l-x,R-x,left+p("Left"),left+c.clientWidth-p("Right"),I);dy=Math.max(-c.scrollTop,Math.min(c.scrollHeight-c.clientHeight-c.scrollTop,dy));dx=Math.max(n-c.scrollLeft,Math.min(n+c.scrollWidth-c.clientWidth-c.scrollLeft,dx));if(dx||dy)go({left:dx,top:dy,behavior:H});x+=dx;y+=dy;},u=document.scrollingElement||document.documentElement;while(!f){e=e.parentElement||(e.getRootNode&&e.getRootNode().host);if(!e)break;if(e===u||e===document.documentElement)continue;var h=getComputedStyle(document.documentElement),s=getComputedStyle(e),c=e.getBoundingClientRect();if(e===document.body&&h.overflowX+h.overflowY==="visiblevisible")continue;if(/auto|scroll|hidden/.test(s.overflowX+s.overflowY))w(c.top+e.clientTop,c.left+e.clientLeft,e,s,e.scrollBy.bind(e));f=s.position==="fixed";}if(!f)w(0,0,u,getComputedStyle(u),window.scrollBy.bind(window));};`;

/**
 * Click-to-zoom image listener (adapted from T3 Code) that reports the clicked image and
 * the page's non-linked image gallery to the host so RustCode's Lightbox can open it.
 */
export const OPEN_IMAGE_SCRIPT = `window.addEventListener("click",function(e){var t=e.composedPath()[0],u;if(!e.isTrusted||e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey||!t||t.tagName!=="IMG"||t.closest("a[href],button"))return;u=t.currentSrc||t.src;if(u)setTimeout(function(){var g=[],i=-1;if(e.defaultPrevented)return;Array.prototype.forEach.call(document.images,function(m){var v=m.currentSrc||m.src;if(!v||m.closest("a[href],button"))return;if(m===t)i=g.length;g.push({src:v,alt:m.alt||m.title||""});});post({type:"open-image",src:u,alt:t.alt||t.title||"",images:g,index:i});});});`;

/**
 * Unhandled Escape key forwarder (adapted from T3 Code) so pressing Escape inside an enlarged
 * view closes the dialog cleanly after the page's own bubble listeners have had a chance to handle it.
 */
export const ESCAPE_FORWARD_SCRIPT = `window.addEventListener("keydown",function(event){if(!event.isTrusted||event.key!=="Escape"||event.isComposing||event.repeat||document.fullscreenElement||document.querySelector(":modal"))return;var forward=function(bubbled){if(bubbled!==event||event.defaultPrevented||event.cancelBubble)return;post({type:"escape"});};window.addEventListener("keydown",forward);setTimeout(function(){window.removeEventListener("keydown",forward);});},true);`;

const FULL_DOC_START = /^\s*(?:<!doctype\s+html\b|<html(?:\s|>))/i;
const SHORTHAND_LINE = /^\s*::\s*[a-z]/m;

/** Whether the source is a full standalone HTML document rather than a `::` shorthand / kit fragment. */
export function isFullHtmlDocument(source: string): boolean {
  return FULL_DOC_START.test(source) && !SHORTHAND_LINE.test(source);
}

function blankNonMarkup(html: string): string {
  const scan = html.replace(
    /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)\b[\s\S]*?(?:<\/\1\s*>|$)|<plaintext\b[\s\S]*$/gi,
    (match) => " ".repeat(match.length),
  );
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let at = 0;
  for (const match of scan.matchAll(/<(\/?)template(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?>/gi)) {
    if (!match[1]) {
      if (depth++ === 0) start = match.index;
    } else if (depth > 0 && --depth === 0) {
      const end = match.index + match[0].length;
      parts.push(scan.slice(at, start), " ".repeat(end - start));
      at = end;
    }
  }
  if (depth > 0) {
    parts.push(scan.slice(at, start), " ".repeat(scan.length - start));
    at = scan.length;
  }
  parts.push(scan.slice(at));
  return parts.join("");
}

function hasViewportMeta(markup: string): boolean {
  for (const [, attrs = ""] of markup.matchAll(/<meta(?=[\s/])((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi)) {
    for (const [, attrName, doubleQuoted, singleQuoted, unquoted] of attrs.matchAll(
      /([^\s"'/<=>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
    )) {
      if (attrName?.toLowerCase() === "name") {
        const value = doubleQuoted ?? singleQuoted ?? unquoted;
        if (value?.toLowerCase() === "viewport") return true;
        break;
      }
    }
  }
  return false;
}

/**
 * Injects charset, viewport, CSP, theme stylesheet, and runtime bridge into a full HTML document's
 * `<head>` (adapted from T3 Code's `injectHtmlRenderBootstrap`), preserving all author styles and scripts.
 */
export function injectHtmlDocument(html: string, headInjection: string): string {
  const scan = blankNonMarkup(html);
  const meta = [
    /<meta\s[^<>]*charset/i.test(scan.slice(0, 4096)) ? "" : '<meta charset="utf-8">',
    hasViewportMeta(scan) ? "" : '<meta name="viewport" content="width=device-width, initial-scale=1">',
    headInjection,
  ].join("");
  const headOpen = /<head(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(scan);
  if (headOpen) {
    const at = headOpen.index + headOpen[0].length;
    return html.slice(0, at) + meta + html.slice(at);
  }
  const htmlOpen = /<html(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(scan);
  if (htmlOpen) {
    const at = htmlOpen.index + htmlOpen[0].length;
    return `${html.slice(0, at)}<head>${meta}</head>${html.slice(at)}`;
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) {
    const at = doctype[0].length;
    return `${html.slice(0, at)}<head>${meta}</head>${html.slice(at)}`;
  }
  return `<!doctype html><head>${meta}</head>${html}`;
}

export const REPORT_HEADING = `
  const spaceForActions = () => {
    const root = document.getElementById("rc-root") || document.body;
    const first = root.querySelector(":scope > :not(title, style, script, link, meta, template)");
    if (!first?.matches("h1, h2, h3") || first.childElementCount || !first.textContent.trim()) return false;
    const box = first.getBoundingClientRect();
    if (box.top < 0 || box.top > 10 || box.bottom < 18 || getComputedStyle(first).direction !== "ltr") return false;
    const title = document.createRange();
    title.selectNodeContents(first);
    const edge = document.documentElement.clientWidth;
    if (title.getBoundingClientRect().right > edge - 72) return false;
    for (const x of [edge - 48, edge - 16]) {
      for (const y of [6, 22]) {
        const node = document.elementFromPoint(x, y);
        if (node && node !== first && !node.contains(first)) return false;
      }
    }
    return first.textContent.trim() === document.title ? "title" : "heading";
  };
`;
