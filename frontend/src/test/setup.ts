import { afterEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';

// jsdom does not implement these browser APIs.
Element.prototype.scrollIntoView = vi.fn();
Range.prototype.getBoundingClientRect = () => ({
  x: 40, y: 40, left: 40, top: 40, right: 240, bottom: 60, width: 200, height: 20, toJSON: () => ({}),
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});
