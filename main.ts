import {
	App,
	Editor,
	Menu,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	moment,
	requestUrl,
	RequestUrlParam,
	RequestUrlResponse,
} from "obsidian";

import en from "./locale/en";
import zhCN from "./locale/zh-cn";

const localeMap: { [k: string]: Partial<typeof en> } = {
	en,
	"zh-cn": zhCN,
};

const locale = localeMap[moment.locale()];

export function t(str: keyof typeof en): string {
	return (locale && locale[str]) || en[str];
}

interface ObsidianNiftyLinksPluginSettings {
	fixedWidth: boolean;
	microlinkApiKey: string;
}

const DEFAULT_SETTINGS: ObsidianNiftyLinksPluginSettings = {
	fixedWidth: false,
	microlinkApiKey: "",
};

/** Information about a web page, enough to build a Nifty Links card. */
interface LinkInfo {
	url: string;
	title: string;
	description: string;
	image: string;
	favicon: string;
}

type LinkInfoProvider = (url: string) => Promise<LinkInfo>;

const BROWSER_USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MICROLINK_API = "https://api.microlink.io/?url=";
const IFRAMELY_API = "http://iframely.server.crestify.com/iframely?url=";

/** Collapse every run of whitespace (including newlines) into a single space. */
function normalizeWhitespace(text: string): string {
	return (text || "").replace(/\s+/g, " ").trim();
}

/** Titles that bot-protection pages and JavaScript-only shells show instead of the real page title. */
const PLACEHOLDER_TITLE =
	/^(just a moment|attention required|access denied|security check|please wait|loading|安全验证|访问验证|人机验证|验证码|访问被拒绝|加载中)/i;

function escapeHtml(text: string): string {
	return (text || "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function getHeader(headers: Record<string, string>, name: string): string {
	const key = Object.keys(headers || {}).find((k) => k.toLowerCase() === name);
	return key ? headers[key] : "";
}

/** Decode a response body using the charset from the Content-Type header, or from the HTML itself. */
function decodeBody(body: ArrayBuffer, contentType: string): string {
	let charset = /charset=["']?([\w-]+)/i.exec(contentType || "")?.[1];
	if (!charset) {
		const head = new TextDecoder("windows-1252").decode(body.slice(0, 4096));
		charset = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
	}
	try {
		return new TextDecoder(charset).decode(body);
	} catch {
		return new TextDecoder().decode(body);
	}
}

function parseJson(text: string): any {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

class NiftyLinksSettingTab extends PluginSettingTab {
	plugin: ObsidianNiftyLinksPlugin;

	constructor(app: App, plugin: ObsidianNiftyLinksPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	async display(): Promise<void> {
		const { containerEl } = this;

		containerEl.empty();

		new Setting(containerEl)
			.setName(t("Fixed width"))
			.setDesc(t("Set the width of Nifty Links cards to a fixed 700px"))
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.fixedWidth)
					.onChange(async (value) => {
						this.plugin.settings.fixedWidth = value;
						await this.plugin.saveSettings();
						this.plugin.updateStyles();
					})
			);

		new Setting(containerEl)
			.setName(t("Microlink API key"))
			.setDesc(
				t(
					"Optional. Microlink is only used when the page can't be read directly. Without a key it allows 5 requests per day; a free key from dashboard.microlink.io raises that to 25."
				)
			)
			.addText((text) =>
				text
					.setPlaceholder("ml_…")
					.setValue(this.plugin.settings.microlinkApiKey)
					.onChange(async (value) => {
						this.plugin.settings.microlinkApiKey = value.trim();
						await this.plugin.saveSettings();
					})
			);
	}
}

export default class ObsidianNiftyLinksPlugin extends Plugin {
	settings: ObsidianNiftyLinksPluginSettings;

	async onload() {
		await this.loadSettings();

		this.addSettingTab(new NiftyLinksSettingTab(this.app, this));

		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu: Menu, editor: Editor) => {
				const selection = editor.getSelection();
				if (selection && this.normalizeUrl(selection)) {
					menu.addItem((item) => {
						item
							.setTitle(t("Convert to Nifty Link"))
							.setIcon("link")
							.onClick(async () => {
								await this.urlToMarkdown(editor);
							});
					});
				}
			})
		);

		this.registerMarkdownCodeBlockProcessor("NiftyLinks", (source, el) => {
			const data: Record<string, string> = {};
			for (const line of source.split("\n")) {
				const idx = line.indexOf(":");
				if (idx === -1) continue;
				data[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
			}

			const url = data.url || "";
			const title = normalizeWhitespace(data.title || "");
			const description = normalizeWhitespace(data.description || "");
			const imageLink = data.image || "";
			const iconLink = data.favicon || "";

			const cardTextStyle = imageLink ? "" : ' style="width: 100%;"';

			const iconHTML = iconLink ? `<img class="nifty-link-icon" src="${escapeHtml(iconLink)}">` : "";

			const imageContainerHTML = imageLink
				? `
		  <div class="nifty-link-image-container">
			<div class="nifty-link-image" style="background-image: url('${escapeHtml(imageLink)}')"></div>
		  </div>`
				: "";

			const html = `
		  <div class="nifty-link-card-container">
			<a class="nifty-link-card" href="${escapeHtml(url)}" target="_blank">
			  <div class="nifty-link-card-text"${cardTextStyle}>
				<div class="nifty-link-card-title">${escapeHtml(title)}</div>
				<div class="nifty-link-card-description">${escapeHtml(description)}</div>
				<div class="nifty-link-href">
				  ${iconHTML}${escapeHtml(url)}
				</div>
			  </div>
			  ${imageContainerHTML}
			</a>
		  </div>
		`;

			el.innerHTML = html;
		});

		this.updateStyles();
	}

	onunload() {
		console.log("unloading plugin");
	}

	/** Turn the selected text into an absolute http(s) URL, or return null if it isn't one. */
	normalizeUrl(text: string): string | null {
		text = (text || "").trim();
		if (!text) return null;
		// Bare domains such as "example.com/path" are accepted too.
		if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
			text = "https://" + text;
		}
		try {
			const parsed = new URL(text);
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
			return parsed.hostname ? parsed.href : null;
		} catch {
			return null;
		}
	}

	/** requestUrl with a timeout, so a hung server can't block the conversion forever. */
	async request(param: RequestUrlParam, timeoutMs: number): Promise<RequestUrlResponse> {
		if (typeof requestUrl !== "function") {
			throw new Error(t("Link conversion only works in the desktop version of Obsidian"));
		}
		let timer: number | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = window.setTimeout(() => reject(new Error(t("Request timed out"))), timeoutMs);
		});
		try {
			return await Promise.race([requestUrl({ ...param, throw: false }), timeout]);
		} finally {
			window.clearTimeout(timer);
		}
	}

	/** Read Open Graph / meta tags straight from the page: no third-party service, no quota. */
	async fetchFromPage(url: string): Promise<LinkInfo> {
		const response = await this.request(
			{
				url,
				headers: {
					"User-Agent": BROWSER_USER_AGENT,
					Accept: "text/html,application/xhtml+xml",
				},
			},
			15000
		);
		if (response.status >= 400) {
			throw new Error(`HTTP ${response.status}`);
		}

		const html = decodeBody(response.arrayBuffer, getHeader(response.headers, "content-type"));
		const doc = new DOMParser().parseFromString(html, "text/html");

		const content = (selector: string): string =>
			doc.querySelector(selector)?.getAttribute("content")?.trim() || "";
		const absolute = (value: string): string => {
			if (!value) return "";
			try {
				return new URL(value, url).href;
			} catch {
				return "";
			}
		};

		const title = normalizeWhitespace(
			content('meta[property="og:title"]') ||
				content('meta[name="twitter:title"]') ||
				doc.querySelector("title")?.textContent ||
				""
		);
		const description =
			content('meta[property="og:description"]') ||
			content('meta[name="description"]') ||
			content('meta[name="twitter:description"]');
		const image = absolute(
			content('meta[property="og:image"]') ||
				content('meta[property="og:image:secure_url"]') ||
				content('meta[name="twitter:image"]') ||
				content('meta[name="twitter:image:src"]')
		);
		let favicon = absolute(
			doc.querySelector('link[rel~="icon"]')?.getAttribute("href") ||
				doc.querySelector('link[rel="apple-touch-icon"]')?.getAttribute("href") ||
				""
		);
		if (!favicon) {
			favicon = await this.probeFavicon(url);
		}

		if (!title) {
			throw new Error(t("No page title found"));
		}
		if (PLACEHOLDER_TITLE.test(title)) {
			throw new Error(t("The page refuses to be read directly"));
		}

		return { url, title, description: normalizeWhitespace(description), image, favicon };
	}

	/** Fall back to the conventional /favicon.ico, but only if the site really serves one. */
	async probeFavicon(url: string): Promise<string> {
		const favicon = new URL("/favicon.ico", url).href;
		try {
			const response = await this.request({ url: favicon }, 5000);
			const contentType = getHeader(response.headers, "content-type");
			return response.status === 200 && !contentType.startsWith("text/html") ? favicon : "";
		} catch {
			return "";
		}
	}

	/** Microlink runs a headless browser, so it also works for pages that block direct requests. */
	async fetchFromMicrolink(url: string): Promise<LinkInfo> {
		let api = MICROLINK_API + encodeURIComponent(url);
		if (this.settings.microlinkApiKey) {
			api += "&apikey=" + encodeURIComponent(this.settings.microlinkApiKey);
		}
		const response = await this.request({ url: api }, 30000);
		const result = parseJson(response.text);
		if (!result || result.status !== "success" || !result.data) {
			throw new Error((result && result.message) || `HTTP ${response.status}`);
		}

		const data = result.data;
		if (!data.title) {
			throw new Error(t("No page title found"));
		}
		return {
			url: data.url || url,
			title: normalizeWhitespace(data.title),
			description: normalizeWhitespace(data.description || ""),
			image: (data.image && data.image.url) || "",
			favicon: (data.logo && data.logo.url) || "",
		};
	}

	/** The Iframely server this plugin originally relied on. Kept as a last resort in case it comes back. */
	async fetchFromIframely(url: string): Promise<LinkInfo> {
		const response = await this.request({ url: IFRAMELY_API + encodeURIComponent(url) }, 15000);
		const data = parseJson(response.text);
		if (!data) {
			throw new Error(`HTTP ${response.status}`);
		}
		if (data.code) {
			throw new Error(data.message || `Iframely ${data.code}`);
		}

		const links: Array<{ type?: string; rel?: string[]; href?: string }> = Array.isArray(data.links)
			? data.links
			: [];
		const image = links.find((l) => l.type?.startsWith("image") && l.rel?.includes("twitter"))?.href || "";
		const favicon = links.find((l) => l.type?.startsWith("image") && l.rel?.includes("icon"))?.href || "";
		const meta = data.meta || {};
		if (!meta.title) {
			throw new Error(t("No page title found"));
		}
		return {
			url,
			title: normalizeWhitespace(meta.title),
			description: normalizeWhitespace(meta.description || ""),
			image,
			favicon,
		};
	}

	async urlToMarkdown(editor: Editor): Promise<boolean> {
		const url = editor.somethingSelected() ? this.normalizeUrl(editor.getSelection()) : null;
		if (!url) return false;

		const providers: Array<[string, LinkInfoProvider]> = [
			[t("Page"), (u) => this.fetchFromPage(u)],
			["Microlink", (u) => this.fetchFromMicrolink(u)],
			["Iframely", (u) => this.fetchFromIframely(u)],
		];

		const notice = new Notice(t("Fetching link info…"), 0);
		let info: LinkInfo | null = null;
		const failures: string[] = [];
		for (const [label, provider] of providers) {
			try {
				info = await provider(url);
				break;
			} catch (error) {
				failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		notice.hide();

		if (!info) {
			const fragment = document.createDocumentFragment();
			const appendLine = (text: string, cls?: string) => {
				const div = document.createElement("div");
				if (cls) div.className = cls;
				div.textContent = text;
				fragment.appendChild(div);
			};
			appendLine(t("Failed to convert link"));
			for (const failure of failures) {
				appendLine(failure, "nifty-link-notice-detail");
			}
			new Notice(fragment, 15000);
			return false;
		}

		const lines = [
			`url: ${info.url}`,
			`title: ${info.title}`,
			`description: ${info.description}`,
			`favicon: ${info.favicon}`,
		];
		if (info.image) {
			lines.push(`image: ${info.image}`);
		}
		editor.replaceSelection("\n```NiftyLinks\n" + lines.join("\n") + "\n```\n");
		return true;
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	updateStyles() {
		document.body.classList.toggle("nifty-links-fixed-width", this.settings.fixedWidth);
	}
}
