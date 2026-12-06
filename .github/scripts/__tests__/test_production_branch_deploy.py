"""main 是正式環境分支：push main 的部署結果必須等同過去 push production。

過去 production 分支部署的事實（不可改變）：
- Docker image tag `production`（`<user>/app:production-<sha>`）、NODE_ENV=prod
- GitHub environment `production`
- deploy job APP_ENV=prod（讀 `.env.prod`）、APP_SERVICE=production_app
- post-deploy 驗證 job APP_SERVICE=production_app
"""
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

import yaml

WORKFLOWS = Path(__file__).resolve().parents[2] / "workflows"


def load(name):
    with open(WORKFLOWS / name, encoding="utf-8") as handle:
        return yaml.safe_load(handle)


def triggers(workflow):
    # PyYAML 把 `on` 解析成 True
    return workflow.get("on", workflow.get(True))


def run_step(script, replacements):
    for placeholder, value in replacements.items():
        script = script.replace(placeholder, value)
    with tempfile.TemporaryDirectory() as tmp:
        env_file = Path(tmp) / "env"
        out_file = Path(tmp) / "out"
        env_file.touch()
        out_file.touch()
        subprocess.run(
            ["bash", "-e", "-c", script],
            check=True,
            env={**os.environ, "GITHUB_ENV": str(env_file), "GITHUB_OUTPUT": str(out_file)},
        )
        parse = lambda f: dict(
            line.split("=", 1) for line in f.read_text().splitlines() if "=" in line
        )
        return parse(env_file), parse(out_file)


def evaluate(expression, image_tag):
    """評估 `${{ a == 'x' && 'y' || 'z' }}` 這類 GitHub expression（非空字串皆為 truthy）。"""
    inner = re.fullmatch(r"\$\{\{\s*(.*?)\s*\}\}", expression.strip()).group(1)
    python = (
        inner.replace("needs.build.outputs.image-tag", "image_tag")
        .replace("&&", " and ")
        .replace("||", " or ")
    )
    assert re.fullmatch(r"[\w\s'=()\-]+", python), python
    return eval(python, {"__builtins__": {}}, {"image_tag": image_tag})


def step(job, name):
    return next(s for s in job["steps"] if s.get("name") == name)


class ContinuousDeliveryProductionBranchTest(unittest.TestCase):
    def setUp(self):
        self.workflow = load("continuous-delivery.yml")
        self.meta = step(self.workflow["jobs"]["build"], "Set Environment Variables")["run"]

    def image_tag_for(self, ref):
        env, output = run_step(self.meta, {"${{ github.ref }}": ref})
        return env, output["image-tag"]

    def test_push_triggers_only_main_and_dev(self):
        branches = triggers(self.workflow)["push"]["branches"]
        self.assertEqual(sorted(branches), ["dev", "main"])

    def test_main_builds_the_production_image(self):
        env, tag = self.image_tag_for("refs/heads/main")
        self.assertEqual(tag, "production")
        self.assertEqual(env["IMAGE_TAG"], "production")
        self.assertEqual(env["CACHE_TAG"], "production")
        self.assertEqual(env["NODE_ENV"], "prod")

    def test_dev_still_builds_the_dev_image(self):
        env, tag = self.image_tag_for("refs/heads/dev")
        self.assertEqual(tag, "dev")
        self.assertEqual(env["NODE_ENV"], "dev")

    def test_main_deploys_to_production_app_with_prod_env_file(self):
        _, tag = self.image_tag_for("refs/heads/main")
        deploy = self.workflow["jobs"]["deploy"]
        deploy_env = step(deploy, "Deploy to Linode")["env"]
        self.assertEqual(evaluate(deploy["environment"], tag), "production")
        self.assertEqual(evaluate(deploy_env["APP_ENV"], tag), "prod")
        self.assertEqual(evaluate(deploy_env["APP_SERVICE"], tag), "production_app")

    def test_dev_deploys_to_dev_app(self):
        _, tag = self.image_tag_for("refs/heads/dev")
        deploy = self.workflow["jobs"]["deploy"]
        deploy_env = step(deploy, "Deploy to Linode")["env"]
        self.assertEqual(evaluate(deploy["environment"], tag), "development")
        self.assertEqual(evaluate(deploy_env["APP_SERVICE"], tag), "dev_app")


class EmergencyRebuildProductionBranchTest(unittest.TestCase):
    def setUp(self):
        self.workflow = load("emergency-rebuild.yml")
        job = self.workflow["jobs"]["emergency-rebuild"]
        self.job = job
        self.script = step(job, "Set environment variables")["run"]

    def test_main_rebuild_uses_production_image_tag_and_environment(self):
        env, _ = run_step(self.script, {"${{ inputs.branch }}": "main"})
        self.assertEqual(env["IMAGE_TAG"], "production")
        self.assertEqual(env["NODE_ENV"], "prod")
        expression = self.job["environment"].replace("inputs.branch", "'main'")
        self.assertIn("'main' == 'main' && 'production'", expression)

    def test_dev_rebuild_uses_dev_image_tag(self):
        env, _ = run_step(self.script, {"${{ inputs.branch }}": "dev"})
        self.assertEqual(env["IMAGE_TAG"], "dev")


if __name__ == "__main__":
    unittest.main()
