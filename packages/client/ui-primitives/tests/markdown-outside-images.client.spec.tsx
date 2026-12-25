// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { contextMenuHook } from '@deepseek-ai/dsh-client-test-runtime'
import { MarkdownDelegateProvider } from '../src/markdown/MarkdownDelegate.tsx'
import { MarkdownText } from './markdown-test-components.tsx'
import { markdownLabels } from './labels.client.ts'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

const OUTSIDE = 'https://images.example.net/a/chart.png?size=2'
const placeholders = (root: ParentNode): HTMLAnchorElement[] => [...root.querySelectorAll<HTMLAnchorElement>('a[data-outside-image]')]

describe('images from other sites', () => {
  it.each([
    ['direct', `![Chart](${OUTSIDE})`],
    ['reference', `![Chart][c]\n\n[c]: ${OUTSIDE}`],
    ['in a table', `| a |\n| - |\n| ![Chart](${OUTSIDE}) |`],
    ['in a quote', `> ![Chart](${OUTSIDE})`],
    ['in a footnote', `Text[^1]\n\n[^1]: ![Chart](${OUTSIDE})`],
  ])('shows a link that opens a new tab instead of loading: %s', (_name, text) => {
    const { container } = render(<MarkdownText text={text} />)
    expect(container.querySelector('img')).toBeNull()
    const [link, ...rest] = placeholders(container)
    expect(rest).toEqual([])
    expect(link?.href).toBe(OUTSIDE)
    expect(link?.target).toBe('_blank')
    expect(link?.rel).toBe('noopener noreferrer')
    expect(link?.textContent).toContain('Chart')
    expect(link?.textContent).toContain(OUTSIDE)
    expect(link?.textContent).toContain(markdownLabels.outsideImage)
  })

  it.each([
    ['another port', 'http://localhost:9/x.png'],
    ['another scheme', 'https://localhost:3000/x.png'],
    ['an address of the own network', 'http://192.168.1.1/x.png'],
    ['the own host as a user name', 'http://localhost:3000@example.net/x.png'],
    ['the own host as a prefix', 'http://localhost:3000.example.net/x.png'],
    ['upper case', 'HTTPS://EXAMPLE.NET/x.png'],
  ])('treats %s as another site', (_name, url) => {
    const { container } = render(<MarkdownText text={`![x](${url})`} />)
    expect(container.querySelector('img')).toBeNull()
    expect(placeholders(container)).toHaveLength(url.includes('3000.') ? 0 : 1)
  })

  it('loads absolute images of the own origin', () => {
    const own = `${window.location.origin}/api/file?path=%2Fa.png`
    const { container } = render(<MarkdownText text={`![Own](${own}) ![Upper](${own.replace('http', 'HTTP')})`} />)
    expect([...container.querySelectorAll('img')].map(image => image.src)).toEqual([own, own])
    expect(placeholders(container)).toEqual([])
  })

  it.each(['//images.example.net/x.png', '\\\\images.example.net\\x.png'])('never turns %s into an image or a placeholder', (url) => {
    const { container } = render(<MarkdownText text={`![Alt](${url})`} />)
    expect(container.querySelector('img')).toBeNull()
    expect(placeholders(container)).toEqual([])
    expect(screen.getByText('Alt')).toBeTruthy()
  })

  it('never loads one while the text grows character by character, and offers only complete addresses', () => {
    const text = `![Chart](${OUTSIDE}) and ![Ref][c]\n\n[c]: ${OUTSIDE}\n\nEnd`
    const view = render(<MarkdownText text="" streaming />)
    for (let length = 1; length <= text.length; length++) {
      view.rerender(<MarkdownText text={text.slice(0, length)} streaming />)
      expect(view.container.querySelector('img')).toBeNull()
      for (const link of placeholders(view.container)) expect(link.href).toBe(OUTSIDE)
    }
    expect(placeholders(view.container)).toHaveLength(1)
    expect(screen.getByText('Ref').closest('a')).toBeNull()
    view.rerender(<MarkdownText text={text} />)
    expect(placeholders(view.container).map(link => link.href)).toEqual([OUTSIDE, OUTSIDE])
  })

  it('keeps the placeholder element while later text arrives', () => {
    const view = render(<MarkdownText text={`![Chart](${OUTSIDE})`} streaming />)
    const [first] = placeholders(view.container)
    view.rerender(<MarkdownText text={`![Chart](${OUTSIDE}) more`} streaming />)
    expect(placeholders(view.container)[0]).toBe(first)
    expect(first).toBeDefined()
  })

  it('stands beside a surrounding link, never inside it', () => {
    const { container } = render(<MarkdownText text={
      `[![Badge](${OUTSIDE})](https://example.org/one) [text **![Deep](${OUTSIDE})**][two] [![](${OUTSIDE})](https://example.org/three)\n\n[two]: https://example.org/two`
    } />)
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('a a, a button')).toBeNull()
    expect(placeholders(container)).toHaveLength(3)
    expect(screen.getByRole('link', { name: 'Badge' }).getAttribute('href')).toBe('https://example.org/one')
    expect(screen.getByRole('link', { name: 'text Deep' }).getAttribute('href')).toBe('https://example.org/two')
    expect(container.querySelector('a[href="https://example.org/three"]')?.textContent).toBe('https://example.org/three')
  })

  it('offers the link menu for its address', () => {
    const openContextMenu = vi.fn()
    const { container } = render(<MarkdownDelegateProvider getTriggerProps={contextMenuHook(openContextMenu)().getTriggerProps}>
      <MarkdownText text={`![Chart](${OUTSIDE})`} />
    </MarkdownDelegateProvider>)
    fireEvent.contextMenu(placeholders(container)[0]!)
    expect(openContextMenu).toHaveBeenCalledExactlyOnceWith({ kind: 'url', url: OUTSIDE }, expect.any(Object))
  })

  it('does not hand the address to the owner\'s link handler', () => {
    const openExternalLink = vi.fn()
    const { container } = render(<MarkdownDelegateProvider openExternalLink={openExternalLink}>
      <MarkdownText text={`![Chart](${OUTSIDE})`} />
    </MarkdownDelegateProvider>)
    const [link] = placeholders(container)
    link?.addEventListener('click', (event) => { event.preventDefault() })
    link?.click()
    expect(link).toBeDefined()
    expect(openExternalLink).not.toHaveBeenCalled()
  })

  it('cuts a long address in the middle, keeps the end of the host, and shows all of it on keyboard focus', () => {
    const host = `accounts.trusted.example.${'padding-'.repeat(12)}x.real-owner.net`
    const url = `https://${host}/${'folder/'.repeat(20)}last-part.png`
    const { container } = render(<MarkdownText text={`![Long](${url})`} />)
    const link = placeholders(container)[0]!
    expect(link.href).toBe(url)
    expect(link.textContent).not.toContain(url)
    expect(link.querySelector('[data-host]')?.textContent).toMatch(/^accounts.*….*\.real-owner\.net$/u)
    expect(link.textContent).toMatch(/….*last-part\.png$/u)
    vi.spyOn(link, 'matches').mockReturnValue(true)
    act(() => { link.focus() })
    expect(screen.getByText(url)).toBeTruthy()
  })

  it('shows an international host in its ASCII form and a user name before the host', () => {
    const { container } = render(<MarkdownText text="![x](https://trusted.example@b%C3%BCcher.example/x.png)" />)
    const link = placeholders(container)[0]!
    expect(link.querySelector('[data-host]')?.textContent).toBe('xn--bcher-kva.example')
    expect(link.textContent).toContain('https://trusted.example@xn--bcher-kva.example/x.png')
  })

  it('needs neither alternative text nor a label', () => {
    const { container } = render(<MarkdownText text={`![](${OUTSIDE})`} labels={{ code: markdownLabels.code, footnotes: 'Footnotes' }} />)
    expect(placeholders(container)[0]?.textContent).toBe(OUTSIDE)
  })
})
