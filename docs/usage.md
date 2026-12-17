# sightline-audit 使用指南

[返回首页](../README.md) · [批量审核](#批量审核) · [容器自检](#容器自检) · [桌面客户端](#桌面客户端) · [开发与测试](#开发与测试)

## 批量审核

先按[本地部署](../README.md#本地部署)安装项目、配置模型并构建规则库。以下命令在项目根目录执行。推理、标注和原图复核会调用配置的模型服务。

如果你新开了终端，先设置资料包路径。

```bash
KIT="$(node --env-file=.env -p 'process.env.AUDIT_PACKAGE_DIR')"
INPUT="$KIT/03_公开开发集/inputs/audit_inputs.jsonl"
```

### 审核商品

```bash
./run.sh infer --input "$INPUT" --artifacts var/artifacts --out var/predictions.jsonl
```

### 标注原图证据

```bash
ANNO="$KIT/03_公开开发集/标注样例/inputs"
./run.sh annotate --input "$ANNO/tasks.jsonl" --targets "$ANNO/targets.jsonl" \
  --artifacts var/artifacts --out var/annotations.jsonl
```

### 根据反馈修订规则

复制反馈样例，将 `base_artifact_sha256` 填为构建时输出的 `digest`，再填写本次审核的单元编号和修改建议。

```bash
cp -n "$KIT/04_最小对接样例/feedback.example.json" var/feedback.json
```

编辑好 `var/feedback.json` 后，生成一份可与原规则对照的候选版本。

```bash
./run.sh iterate --base var/artifacts --feedback var/feedback.json \
  --input "$INPUT" --out var/candidate
```

### 查看结论和证据质量

用刚才的审核结果生成两份报告。`quality` 对比审核结论与参考答案，`evidence` 检查原图能否支持引用的内容。

```bash
GOLD="$KIT/03_公开开发集/references/audit_gold.jsonl"
./run.sh evaluate --plugin quality --inputs "$INPUT" --outputs var/predictions.jsonl \
  --references "$GOLD" --out var/quality.json
./run.sh evaluate --plugin evidence --inputs "$INPUT" --outputs var/predictions.jsonl \
  --references "$GOLD" --out var/evidence.json
```

## 容器自检

<details>
<summary><strong>用资料包中的最小样例检查容器环境</strong></summary>

在项目根目录运行，沿用前面设置的 `KIT`。容器离线执行，输出保存在 `var/container/`。推理和标注步骤会记录模型未连接的状态。

```bash
docker build --tag shein-o2-audit:local .
OUT="$(pwd)/var/container"
mkdir -p "$OUT"
o2_offline() {
  docker run --rm --network none --read-only --tmpfs /tmp \
    --mount "type=bind,src=$KIT,dst=/kit,readonly" \
    --mount "type=bind,src=$OUT,dst=/out" \
    -e AUDIT_PACKAGE_DIR=/kit shein-o2-audit:local "$@"
}
SAMPLE=/kit/04_最小对接样例
DEV=/kit/03_公开开发集
ANNO="$DEV/标注样例/inputs"

o2_offline build --rules "$SAMPLE/rules.jsonl" --config "$SAMPLE/config.json" \
  --out /out/artifacts > "$OUT/build.json"
python3 - "$KIT" "$OUT" <<'PY'
import json
import sys
from pathlib import Path

kit, output = map(Path, sys.argv[1:3])
template = kit / "04_最小对接样例" / "feedback.example.json"
feedback = json.loads(template.read_text(encoding="utf-8"))
feedback["base_artifact_sha256"] = json.loads((output / "build.json").read_text())["digest"]
(output / "feedback.json").write_text(json.dumps(feedback, ensure_ascii=False), encoding="utf-8")
PY

o2_offline infer --input "$ANNO/tasks.jsonl" --artifacts /out/artifacts --out /out/predictions.jsonl
o2_offline annotate --input "$ANNO/tasks.jsonl" --targets "$ANNO/targets.jsonl" \
  --artifacts /out/artifacts --out /out/annotations.jsonl
o2_offline iterate --base /out/artifacts --feedback /out/feedback.json \
  --input "$ANNO/tasks.jsonl" --out /out/candidate
o2_offline evaluate --plugin quality --inputs "$DEV/inputs/audit_inputs.jsonl" \
  --outputs "$DEV/reference_predictions.jsonl" --references "$DEV/references/audit_gold.jsonl" \
  --out /out/quality.json
```

</details>

## 桌面客户端

要打开桌面客户端，请在项目根目录运行以下命令。

```bash
npm run desktop -- --input "$INPUT" --artifacts var/artifacts
```

## 开发与测试

运行项目测试和资料包自带的示例。

```bash
npm run typecheck
npm test
AUDIT_PRODUCT_ACCEPTANCE=1 node --env-file-if-exists=.env --test test/product-acceptance.test.ts
python3 -B "$KIT/04_最小对接样例/smoke.py"
```

第三方依赖、模型服务与摄影来源见 [第三方组件与素材声明](../THIRD_PARTY_NOTICES.md)。
