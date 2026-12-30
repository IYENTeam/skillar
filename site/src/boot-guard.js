// Inlined into the head of the signed-in pages: a script that never arrives cannot report itself.
(function () {
  var failed = false, box = null, main = null;
  function show() {
    if (box) return;
    main = document.getElementById('main');
    if (!main) return void setTimeout(show, 50);
    var style = document.createElement('style');
    style.textContent = '#main[data-boot-failed] > :not(.boot-notice) { display: none !important; }';
    box = document.createElement('div');
    box.className = 'boot-notice';
    box.innerHTML = '<p class="note session-status" role="alert">화면을 불러오지 못했습니다</p>' +
      '<button type="button" class="button primary">다시 열기</button>';
    box.lastChild.onclick = function () { location.reload(); };
    box.appendChild(style);
    main.appendChild(box);
    main.setAttribute('data-boot-failed', '');
  }
  function hide() {
    if (!box) return;
    main.removeAttribute('data-boot-failed');
    box.remove();
    box = null;
  }
  function fail() { failed = true; show(); }
  addEventListener('error', function (event) {
    var target = event.target;
    if (target && (target.tagName === 'SCRIPT' && target.type === 'module' ||
        target.tagName === 'LINK' && target.rel === 'modulepreload')) fail();
  }, true);
  // A part the screen asks for later, which the build loads through its preload helper.
  addEventListener('vite:preloadError', fail);
  var late = setTimeout(show, 15000);
  // Fires only after every module script of the page has run or failed; a slow one that arrived takes the notice away.
  document.addEventListener('DOMContentLoaded', function () {
    clearTimeout(late);
    if (!failed) hide();
  });
})();
