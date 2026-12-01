// Blog archive: keyword search and tag filter over the server-rendered list.
// Loaded only by blog/index.html. The selected tag and query live in the URL.
(function () {
  "use strict";

  var searchInput = document.getElementById("post-search");
  var cards = Array.from(document.querySelectorAll(".filterable-post"));
  var tagButtons = Array.from(document.querySelectorAll(".tag-filter"));
  var resultCount = document.getElementById("result-count");
  var noResults = document.getElementById("no-results");
  var clearSearch = document.getElementById("search-clear");
  var resetFilters = document.getElementById("reset-filters");
  var selectedTag = "";

  function normalize(value) {
    return (value || "").trim().toLocaleLowerCase();
  }

  function updateUrl(query) {
    var params = new URLSearchParams();
    if (selectedTag) {
      params.set("tag", selectedTag);
    }
    if (query) {
      params.set("q", query);
    }
    var nextUrl = window.location.pathname + (params.toString() ? "?" + params.toString() : "");
    window.history.replaceState(null, "", nextUrl);
  }

  function applyFilters() {
    var query = normalize(searchInput.value);
    var visibleCount = 0;

    cards.forEach(function (card) {
      var tags = normalize(card.dataset.tags).split("|").filter(Boolean);
      var haystack = [
        card.dataset.title,
        card.dataset.description,
        card.dataset.tags
      ].join(" ");
      var queryMatch = !query || normalize(haystack).indexOf(query) >= 0;
      var tagMatch = !selectedTag || tags.indexOf(selectedTag) >= 0;
      var visible = queryMatch && tagMatch;
      card.hidden = !visible;
      if (visible) {
        visibleCount += 1;
      }
    });

    resultCount.textContent = String(visibleCount);
    noResults.hidden = visibleCount !== 0;
    clearSearch.hidden = query.length === 0;
    updateUrl(query);
  }

  function selectTag(tag) {
    selectedTag = normalize(tag);
    tagButtons.forEach(function (button) {
      var active = normalize(button.dataset.tag) === selectedTag;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
    applyFilters();
  }

  tagButtons.forEach(function (button) {
    button.addEventListener("click", function () {
      selectTag(button.dataset.tag);
    });
  });

  searchInput.addEventListener("input", applyFilters);
  searchInput.addEventListener("keydown", function (event) {
    if (event.key === "Escape") {
      searchInput.value = "";
      applyFilters();
      searchInput.blur();
    }
  });

  clearSearch.addEventListener("click", function () {
    searchInput.value = "";
    applyFilters();
    searchInput.focus();
  });

  if (resetFilters) {
    resetFilters.addEventListener("click", function () {
      searchInput.value = "";
      selectTag("");
      searchInput.focus();
    });
  }

  var initialParams = new URLSearchParams(window.location.search);
  var initialQuery = initialParams.get("q") || "";
  var initialTag = normalize(initialParams.get("tag"));
  searchInput.value = initialQuery;

  if (initialTag && tagButtons.some(function (button) {
    return normalize(button.dataset.tag) === initialTag;
  })) {
    selectTag(initialTag);
  } else {
    applyFilters();
  }
}());
