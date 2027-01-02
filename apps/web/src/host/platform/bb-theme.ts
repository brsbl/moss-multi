// Moss Next in bb follows bb's theme while Moss's own is System. bb marks its page dark with a `dark` class on its
// <html> (bb's useTheme: applyThemeClass), and Moss Next's frame is on bb's own address, so the frame reads that class
// and watches it. Moss asks for System through one media query, at first paint (routes/__root.tsx) and live
// (vendor/moss/packages/shared/src/state/theme.ts); in bb that query answers bb's theme and says when it changes. Light
// or Dark chosen in Moss still win: Moss asks the query only for System. Off bb's page (no parent, or another site's),
// nothing changes. bb's page outlives the frame, so the frame stops watching it as it goes, or bb's page would keep it in
// memory. The head runs it first (BB_THEME_SCRIPT), before anything asks the query.

/** The script's body, with `w` the frame's window. */
export const BB_THEME_BODY = "var root;try{if(w.parent===w)return;root=w.parent.document.documentElement}catch(e){return}var Q='(prefers-color-scheme: dark)',flat=function(q){return String(q).replace(/\\s+/g,'')},real=w.matchMedia&&w.matchMedia.bind(w),ls=[],dark=function(){return root.classList.contains('dark')},off=function(l){var i=ls.indexOf(l);if(i>=0)ls.splice(i,1)},list={media:Q,onchange:null,get matches(){return dark()},addEventListener:function(t,l){if(t==='change')ls.push(l)},removeEventListener:function(t,l){if(t==='change')off(l)},addListener:function(l){ls.push(l)},removeListener:off,dispatchEvent:function(){return false}},was=dark(),look=function(){var now=dark();if(now===was)return;was=now;var e={matches:now,media:Q};ls.slice().forEach(function(l){l.call(list,e)});if(list.onchange)list.onchange.call(list,e)},seen=new w.MutationObserver(look),watch=function(){seen.observe(root,{attributes:true,attributeFilter:['class']})};watch();w.addEventListener('pagehide',function(){seen.disconnect()});w.addEventListener('pageshow',function(e){if(e.persisted){watch();look()}});w.matchMedia=function(q){return flat(q)===flat(Q)?list:real(q)}";

export const BB_THEME_SCRIPT = '!function(w){' + BB_THEME_BODY + '}(window)';
