import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

export async function loadTs(path, dependencies, clock) {
  const { outputText } = ts.transpileModule(await readFile(new URL(`../../${path}`, import.meta.url), 'utf8'), {
    fileName: path,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  });
  const exports = {};
  new Function('exports', 'require', 'setTimeout', 'clearTimeout', 'console', outputText)(exports, name => {
    assert.ok(Object.hasOwn(dependencies, name), `Unexpected import: ${name}`);
    return dependencies[name];
  }, clock.setTimeout, clock.clearTimeout, { log() {}, warn() {} });
  return exports;
}

export function nodes(tree, predicate) {
  if (tree == null || typeof tree !== 'object') return [];
  if (Array.isArray(tree)) return tree.flatMap(child => nodes(child, predicate));
  return [...(predicate(tree) ? [tree] : []), ...nodes(tree.props?.children, predicate)];
}

export function text(tree) {
  if (tree == null || typeof tree === 'boolean') return '';
  if (Array.isArray(tree)) return tree.map(text).join('');
  return typeof tree === 'object' ? text(tree.props?.children) : String(tree);
}

// A small deterministic hook host, not a native renderer. Execute the actual TSX,
// preserve keyed component state, and drive its native layout/image callbacks.
export function harness() {
  const instances = new Map();
  const natives = new Map();
  const typeIds = new Map();
  const timers = new Map();
  const effects = [];
  let timerId = 0;
  let nativeId = 0;
  let now = 0;
  let active;
  let index = 0;
  let dirty = true;
  let root;
  let tree;
  let seen;
  let mounted = true;
  const clock = {
    setTimeout(callback, delay) {
      const id = ++timerId;
      timers.set(id, { callback, at: now + delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
  };
  function changed(previous, deps) {
    return !previous || !deps || deps.some((value, i) => !Object.is(value, previous.deps[i]));
  }
  function memo(calculate, deps) {
    const slot = index++;
    if (changed(active.hooks[slot], deps)) active.hooks[slot] = { value: calculate(), deps };
    return active.hooks[slot].value;
  }
  const react = {
    memo: component => component,
    useState(initial) {
      const owner = active;
      const slot = index++;
      if (!owner.hooks[slot]) {
        const state = { value: typeof initial === 'function' ? initial() : initial };
        state.set = next => {
          if (!mounted || !owner.mounted) return;
          const value = typeof next === 'function' ? next(state.value) : next;
          if (!Object.is(value, state.value)) { state.value = value; dirty = true; }
        };
        owner.hooks[slot] = state;
      }
      return [owner.hooks[slot].value, owner.hooks[slot].set];
    },
    useRef(initial) {
      const slot = index++;
      active.hooks[slot] ??= { current: initial };
      return active.hooks[slot];
    },
    useMemo: memo,
    useCallback: (callback, deps) => memo(() => callback, deps),
    useEffect(callback, deps) {
      const owner = active;
      const slot = index++;
      const previous = owner.hooks[slot];
      if (!changed(previous, deps)) return;
      const effect = { deps };
      owner.hooks[slot] = effect;
      effects.push(() => {
        previous?.cleanup?.();
        if (owner.mounted) effect.cleanup = callback();
      });
    },
  };
  const runtime = { jsx: (type, props, key) => ({ type, props, key }), Fragment: 'Fragment' };
  runtime.jsxs = runtime.jsx;
  function visit(node, path) {
    if (Array.isArray(node)) return node.map((child, i) => visit(child, `${path}/${child?.key ?? i}`));
    if (node == null || typeof node !== 'object') return node;
    const { type, props, key } = node;
    if (typeof type === 'function') {
      if (!typeIds.has(type)) typeIds.set(type, typeIds.size);
      const id = `${path}:${typeIds.get(type)}:${key ?? ''}`;
      seen.add(id);
      if (!instances.has(id)) instances.set(id, { hooks: [], mounted: true });
      active = instances.get(id);
      index = 0;
      return visit(type(props), `${id}/render`);
    }
    if (props?.ref) {
      const id = `${path}:${type}:${key ?? ''}`;
      seen.add(id);
      if (!natives.has(id)) natives.set(id, { id: ++nativeId, redraws: 0,
        redraw() { this.redraws++; }, animateToRegion() {}, animateCamera() {}, fitToCoordinates() {} });
      props.ref.current = natives.get(id);
    }
    return { ...node, props: { ...props, children: visit(props?.children, `${path}/${key ?? type}`) } };
  }
  function render() {
    let iterations = 0;
    while (dirty || effects.length) {
      assert.ok(++iterations < 60, 'Rendering should settle');
      if (dirty) {
        dirty = false;
        seen = new Set();
        tree = visit(root, 'root');
        for (const [id, instance] of instances) if (!seen.has(id)) {
          instance.mounted = false;
          instance.hooks.forEach(hook => hook?.cleanup?.());
          instances.delete(id);
        }
        for (const id of natives.keys()) if (!seen.has(id)) natives.delete(id);
      }
      effects.splice(0).forEach(effect => effect());
    }
    return tree;
  }
  return {
    react, runtime, clock,
    setRoot(type, props = {}) { root = runtime.jsx(type, props); dirty = true; return render(); },
    render,
    invalidate() { dirty = true; return render(); },
    get tree() { return tree; },
    nodes: predicate => nodes(tree, predicate),
    async drain() { await new Promise(resolve => setImmediate(resolve)); render(); },
    advance(ms) {
      const end = now + ms;
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        now = next[1].at;
        timers.delete(next[0]);
        next[1].callback();
        render();
      }
      now = end;
    },
    unmount() {
      mounted = false;
      for (const instance of instances.values()) instance.hooks.forEach(hook => hook?.cleanup?.());
    },
  };
}

export const native = {
  ...Object.fromEntries(['ActivityIndicator', 'Image', 'KeyboardAvoidingView', 'Modal', 'Pressable',
    'ScrollView', 'Text', 'TextInput', 'View'].map(name => [name, name])),
  Platform: { OS: 'ios' },
  Alert: { alert() {} },
  Share: { share: async () => {} },
  StyleSheet: { create: styles => styles, absoluteFill: {}, absoluteFillObject: {} },
  PanResponder: { create: () => ({ panHandlers: {} }) },
  useWindowDimensions: () => ({ width: 400, height: 800 }),
  Animated: {
    View: 'AnimatedView', add: () => 0,
    Value: class { constructor(value) { this.value = value; } setValue(value) { this.value = value; }
      stopAnimation(callback) { callback(this.value); } },
    spring: () => ({ start: () => {} }),
  },
};

export async function markerModule(host, platform = 'ios') {
  return loadTs('components/map/UserMapMarker.tsx', {
    react: host.react, 'react/jsx-runtime': host.runtime,
    'react-native': { ...native, Platform: { OS: platform } },
    'expo-image': { Image: 'Image' },
    'react-native-maps': { Marker: 'Marker' }, '@/styles/mapstyles': {},
  }, host.clock);
}
