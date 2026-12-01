"use strict";

// Stand-ins for the browser features jsdom lacks. Each takes the window and
// returns the handle a test drives or inspects.

// A 2D context that counts what is drawn. `available: false` makes getContext
// return null, as a browser without canvas support would.
function stubCanvas(window, options) {
  const settings = options || {};
  const drawn = { arcs: 0, strokes: 0 };
  window.HTMLCanvasElement.prototype.getContext = function () {
    if (settings.available === false) return null;
    return {
      setTransform() {}, clearRect() {}, beginPath() {}, fill() {}, moveTo() {}, lineTo() {}, save() {}, restore() {},
      stroke() { drawn.strokes += 1; },
      arc() { drawn.arcs += 1; },
      createLinearGradient() { return { addColorStop() {} }; },
      createRadialGradient() { return { addColorStop() {} }; }
    };
  };
  return drawn;
}

// requestAnimationFrame under the test's control. tick(ms) advances
// performance.now() and runs the frames that were waiting.
function stubFrames(window, startAt) {
  let frames = [];
  let clock = startAt == null ? 1000 : startAt;
  window.performance.now = () => clock;
  window.requestAnimationFrame = (callback) => { frames.push(callback); return frames.length; };
  window.cancelAnimationFrame = () => { frames = []; };
  return {
    pending: () => frames.length,
    now: () => clock,
    tick(ms) {
      clock += ms || 0;
      const waiting = frames;
      frames = [];
      waiting.forEach((callback) => callback(clock));
    }
  };
}

// matchMedia answering from a table of [pattern, matches] pairs; unmatched
// queries are false. set(pattern, matches) flips an answer and notifies the
// listeners registered for the queries it covers.
function stubMedia(window, answers) {
  const table = (answers || []).map(([pattern, matches]) => ({ pattern, matches: Boolean(matches) }));
  const lists = [];
  window.matchMedia = (query) => {
    const rule = table.find((entry) => entry.pattern.test(query));
    const list = {
      media: query,
      matches: rule ? rule.matches : false,
      listeners: [],
      addEventListener(type, listener) { list.listeners.push(listener); },
      removeEventListener(type, listener) { list.listeners = list.listeners.filter((item) => item !== listener); }
    };
    lists.push(list);
    return list;
  };
  return {
    set(pattern, matches) {
      table.filter((entry) => String(entry.pattern) === String(pattern)).forEach((entry) => { entry.matches = matches; });
      lists.filter((list) => pattern.test(list.media)).forEach((list) => {
        list.matches = matches;
        list.listeners.forEach((listener) => listener({ matches, media: list.media }));
      });
    }
  };
}

module.exports = { stubCanvas, stubFrames, stubMedia };
