// @ts-nocheck
/**
 * @fileoverview BrowserService click and type against a mocked puppeteer-core page.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockPage = {
  setViewport: vi.fn(),
  setUserAgent: vi.fn(),
  on: vi.fn(),
  url: vi.fn().mockReturnValue('https://example.com'),
  click: vi.fn(),
  type: vi.fn(),
  waitForNavigation: vi.fn(),
  keyboard: { press: vi.fn() },
};

const mockBrowser = {
  newPage: vi.fn().mockResolvedValue(mockPage),
  close: vi.fn(),
};

const mockPuppeteer = {
  launch: vi.fn().mockResolvedValue(mockBrowser),
};

vi.mock('puppeteer-core', () => ({ ...mockPuppeteer, default: mockPuppeteer }));

import { BrowserService } from '../src/services/browserService.js';

beforeEach(() => {
  vi.clearAllMocks();
  mockPage.url.mockReturnValue('https://example.com');
  mockBrowser.newPage.mockResolvedValue(mockPage);
  mockPuppeteer.launch.mockResolvedValue(mockBrowser);
});

describe('BrowserService.type', () => {
  it('clears the field with a triple click (count: 3) and Backspace before typing', async () => {
    const service = new BrowserService({ executablePath: '/usr/bin/chromium' });
    const result = await service.type('#q', 'Hello', { clear: true });

    expect(result.success).toBe(true);
    expect(mockPage.click).toHaveBeenCalledWith('#q', { count: 3 });
    expect(mockPage.click.mock.calls[0][1]).not.toHaveProperty('clickCount');
    expect(mockPage.keyboard.press).toHaveBeenCalledWith('Backspace');
    expect(mockPage.type).toHaveBeenCalledWith('#q', 'Hello', { delay: 0 });
  });

  it('types without clicking when clear is not set', async () => {
    const service = new BrowserService({ executablePath: '/usr/bin/chromium' });
    await service.type('#q', 'Hello', { delay: 10 });

    expect(mockPage.click).not.toHaveBeenCalled();
    expect(mockPage.keyboard.press).not.toHaveBeenCalled();
    expect(mockPage.type).toHaveBeenCalledWith('#q', 'Hello', { delay: 10 });
  });
});

describe('BrowserService.click', () => {
  it('reports failure when puppeteer refuses the click (e.g. a covered element)', async () => {
    mockPage.click.mockRejectedValueOnce(new Error('Node is covered by another element'));
    const service = new BrowserService({ executablePath: '/usr/bin/chromium' });
    const result = await service.click('#buy');

    expect(result.success).toBe(false);
    expect(result.element).toBe('#buy');
  });

  it('reports the new URL after a navigating click', async () => {
    mockPage.url.mockReturnValueOnce('https://example.com').mockReturnValueOnce('https://example.com/next');
    const service = new BrowserService({ executablePath: '/usr/bin/chromium' });
    const result = await service.click('a.next', { waitForNavigation: true });

    expect(result.success).toBe(true);
    expect(result.newUrl).toBe('https://example.com/next');
    expect(mockPage.waitForNavigation).toHaveBeenCalled();
  });
});
