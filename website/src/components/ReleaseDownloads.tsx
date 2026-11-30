import { useEffect, useState } from "react";
import { ArrowUpRight, Download } from "lucide-react";
import { REPOSITORY, REPOSITORY_URL } from "../data/github";
import { useI18n } from "../i18n/I18n";

const releasesUrl = `${REPOSITORY_URL}/releases`;
const installers = [
  { id: "silicon", suffix: "_aarch64.dmg", platform: "macOS · Apple Silicon (M1–M5)", extension: ".dmg" },
  { id: "intel", suffix: "_x86_64.dmg", platform: "macOS · Intel", extension: ".dmg" },
  { id: "windows", suffix: "_x64-setup.exe", platform: "Windows · x64", extension: ".exe" },
];
const copy = {
  en: { heading: "Download Chorux", releases: "GitHub Releases", preview: "Preview", notes: "Release notes and checksums" },
  ru: { heading: "Скачать Chorux", releases: "GitHub Releases", preview: "Предварительный релиз", notes: "Что нового и контрольные суммы" },
  zh: { heading: "下载 Chorux", releases: "GitHub Releases", preview: "预览版", notes: "发布说明与校验和" },
};

type Installer = typeof installers[number] & { url: string };
type Release = { tag: string; preview: boolean; assets: Installer[] };
type GitHubRelease = { tag_name?: string; draft?: boolean; prerelease?: boolean; assets?: { name?: string; state?: string }[] };

function findRelease(releases: GitHubRelease[], installerId?: string): Release | undefined {
  for (const item of releases) {
    const tag = item.tag_name;
    if (item.draft || !tag || !/^[A-Za-z0-9.-]+$/.test(tag) || !Array.isArray(item.assets)) continue;
    const assets = installers.flatMap((installer) => {
      const file = item.assets?.find(({ state, name }) =>
        state === "uploaded" && name?.startsWith("Chorux_") && name.endsWith(installer.suffix));
      if (!file?.name) return [];
      return [{ ...installer, url: `${releasesUrl}/download/${tag}/${encodeURIComponent(file.name)}` }];
    });
    if (assets.length && (!installerId || assets.some(({ id }) => id === installerId))) {
      return { tag, preview: Boolean(item.prerelease), assets };
    }
  }
}

export function useInstallerRelease(installerId?: string) {
  const [release, setRelease] = useState<Release>();
  useEffect(() => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4500);
    fetch(`https://api.github.com/repos/${REPOSITORY}/releases?per_page=5`, {
      headers: { Accept: "application/vnd.github+json" },
      signal: controller.signal,
    }).then(async (response) => {
      if (!response.ok) return;
      const data: unknown = await response.json();
      if (Array.isArray(data) && !controller.signal.aborted) setRelease(findRelease(data, installerId));
    }).catch(() => {
      // The Releases link is available independently of the API.
    }).finally(() => clearTimeout(timeout));
    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [installerId]);
  return release;
}

export function ReleaseDownloads() {
  const { lang } = useI18n();
  const text = copy[lang];
  const release = useInstallerRelease();
  return (
    <section className="release-downloads" aria-labelledby="download">
      <h2 id="download">{text.heading}</h2>
      {release && <>
        <p>{release.tag}{release.preview ? ` · ${text.preview}` : ""}</p>
        <ul className="release-installers">
          {release.assets.map(({ id, url, platform, extension }) => (
            <li key={id}><a href={url}>
              <Download size={16} aria-hidden="true"/><span>{platform}</span><small>{extension}</small>
            </a></li>
          ))}
        </ul>
      </>}
      <a className="doc-link release-notes" href={release ? `${releasesUrl}/tag/${release.tag}` : releasesUrl}>
        {release ? text.notes : text.releases}<ArrowUpRight size={14} aria-hidden="true"/>
      </a>
    </section>
  );
}
