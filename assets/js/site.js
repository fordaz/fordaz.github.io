// Topic filter on the home page, and the "on this page" table of contents on posts.
(function () {
  var chips = document.querySelectorAll('.chip[data-filter]');
  var cards = document.querySelectorAll('#post-grid .post-card');
  chips.forEach(function (chip) {
    chip.addEventListener('click', function () {
      var f = chip.getAttribute('data-filter');
      chips.forEach(function (c) { c.setAttribute('aria-pressed', String(c === chip)); });
      cards.forEach(function (card) {
        card.hidden = !(f === 'all' || card.getAttribute('data-topic') === f);
      });
    });
  });

  var toc = document.getElementById('toc');
  var prose = document.querySelector('.article .prose');
  if (!toc || !prose) return;
  var heads = Array.prototype.filter.call(prose.querySelectorAll('h1[id], h2[id]'), function (h) {
    return !h.closest('.footnotes');
  });
  if (heads.length < 2) return;
  var top = heads[0].tagName;
  var links = heads.map(function (h) {
    var a = document.createElement('a');
    a.href = '#' + h.id;
    a.textContent = h.textContent;
    if (h.tagName !== top) a.className = 'sub';
    toc.appendChild(a);
    return a;
  });
  toc.parentNode.hidden = false;

  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (!e.isIntersecting) return;
        var i = heads.indexOf(e.target);
        links.forEach(function (l, j) { l.classList.toggle('on', i === j); });
      });
    }, { rootMargin: '0px 0px -70% 0px' });
    heads.forEach(function (h) { io.observe(h); });
  }
})();
