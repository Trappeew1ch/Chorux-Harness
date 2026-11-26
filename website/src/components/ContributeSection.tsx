import { ArrowRight, ArrowUpRight, GitFork } from "lucide-react";
import { useI18n } from "../i18n/I18n";
import { REPOSITORY_URL } from "../data/github";

const COPY = {
  en: {
    title: "Build Chorux with us",
    text: "Chorux is MIT-licensed. Fork the repo, pick an issue or propose an idea, and open a pull request with your changes and test results. Maintainers review changes before merging.",
    fork: "Fork on GitHub", guide: "Contribution guide", issues: "Browse issues",
  },
  ru: {
    title: "Развивайте Chorux вместе с нами",
    text: "Chorux открыт под MIT. Сделайте форк, возьмите задачу из Issues или предложите свою. Присылайте изменения через pull request с результатами проверок. Перед слиянием изменения смотрят сопровождающие проекта.",
    fork: "Сделать форк", guide: "Как внести вклад", issues: "Посмотреть задачи",
  },
  zh: {
    title: "一起开发 Chorux",
    text: "Chorux 采用 MIT 许可。你可以派生仓库、认领问题或提出新想法。提交拉取请求时附上测试结果，维护者会在合并前审查改动。",
    fork: "在 GitHub 上派生", guide: "贡献指南", issues: "浏览问题",
  },
};

export function ContributeSection() {
  const { lang } = useI18n();
  const c = COPY[lang];
  return (
    <section className="section launch-contribute" id="contribute">
      <div className="wrap launch-contribute-inner">
        <div>
          <h2 className="display">{c.title}</h2>
          <p className="lede">{c.text}</p>
        </div>
        <div className="launch-contribute-actions">
          <a className="btn btn-primary" href={`${REPOSITORY_URL}/fork`}><GitFork size={15} aria-hidden="true" />{c.fork}</a>
          <a className="btn btn-alt" href={`${REPOSITORY_URL}/blob/main/CONTRIBUTING.md`}>{c.guide}<ArrowRight size={15} aria-hidden="true" /></a>
          <a className="bench-link" href={`${REPOSITORY_URL}/issues`}>{c.issues}<ArrowUpRight size={13} aria-hidden="true" /></a>
        </div>
      </div>
    </section>
  );
}
