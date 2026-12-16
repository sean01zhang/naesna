(function () {
  'use strict';

  // TOC scroll-spy: highlight the TOC link for the section currently in view.
  // Targets both the desktop TOC (.outline) and mobile TOC (details.toc-mobile).
  var tocLinks = document.querySelectorAll(
    '.outline nav a[href^="#"], details.toc-mobile nav a[href^="#"]'
  );
  if (!tocLinks.length) return;

  // Map TOC hrefs to their heading elements, in TOC (document) order.
  // Only headings that actually appear in the TOC are observed, so this
  // automatically matches whatever heading levels Hugo's TOC includes.
  var headings = [];
  var seen = {};
  tocLinks.forEach(function (link) {
    var href = link.getAttribute('href');
    if (!href || seen[href]) return;
    var id;
    try {
      id = decodeURIComponent(href.slice(1));
    } catch (e) {
      id = href.slice(1);
    }
    var heading = id ? document.getElementById(id) : null;
    if (heading) {
      seen[href] = true;
      headings.push({ href: href, el: heading });
    }
  });
  if (!headings.length) return;

  var OFFSET = 90; // px from viewport top: headings above this line are "passed"
  var ticking = false;

  function setActive(href) {
    tocLinks.forEach(function (link) {
      if (link.getAttribute('href') === href) {
        link.classList.add('active');
      } else {
        link.classList.remove('active');
      }
    });
  }

  function currentHref() {
    // When scrolled to the bottom of the page, highlight the last heading.
    if (
      window.scrollY > 0 &&
      window.scrollY + window.innerHeight >=
        document.documentElement.scrollHeight - 2
    ) {
      return headings[headings.length - 1].href;
    }
    // Last heading whose top is at/above the offset line; first heading if none.
    var href = headings[0].href;
    for (var i = 0; i < headings.length; i++) {
      if (headings[i].el.getBoundingClientRect().top > OFFSET) break;
      href = headings[i].href;
    }
    return href;
  }

  function update() {
    ticking = false;
    setActive(currentHref());
  }

  function onScroll() {
    if (!ticking) {
      ticking = true;
      window.requestAnimationFrame(update);
    }
  }

  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll);

  // Reflect the click immediately, before the smooth scroll settles,
  // and collapse the mobile TOC disclosure if the link lives inside it.
  tocLinks.forEach(function (link) {
    link.addEventListener('click', function () {
      setActive(link.getAttribute('href'));
      var details = link.closest('details.toc-mobile');
      if (details) details.open = false;
    });
  });

  update();
})();
