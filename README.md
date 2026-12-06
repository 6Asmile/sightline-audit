# O2 商品审核助手

把商品申报、包装照片、附签和质检报告放进同一次审核。助手按规则对照型号、日期、尺寸和标识，给出结论，并标出依据在原件的哪一页、哪个位置。

<img src="web/audit-glass.jpg" alt="O2 商品审核助手" width="820">

## 在工作台处理商品

- **发起审单**。在「智能审单」上传材料并说明要核对的问题。打开结果即可对照各份材料、适用条款和原图标注。
- **复核与补拍**。在会话里继续追问，或为缺图、遮挡和字迹不清的部位生成中英补拍单。收到新图后并排查看，按原规则复审。
- **维护规则**。在「合规规则库」查看规则和历史版本。管理员可导入规则、处理反馈、对照新旧版本的审核结果，并发布或回滚。
- **批量处理**。使用命令行批量审核商品和标注证据，导出审核结果及评估报告。

| 材料 | 可上传格式 |
| --- | --- |
| 商品照片与证明 | PNG、JPEG、单帧 WebP、BMP、PDF |
| 商品申报 | DOCX、XLSX、TXT、Markdown、CSV、TSV、JSON、JSONL、XML、YAML |
| 批量材料 | 文件夹、ZIP、7Z、RAR、TAR、GZ、BZ2、XZ |

## 快速开始与命令参考

准备 Node.js 24、Python 3 与 Pillow。查看 PDF 需要 Poppler，读取 7Z 和 RAR 需要 libarchive。启动工作台需要 PostgreSQL 16。

```bash
git clone https://github.com/6Asmile/sightline-audit.git
cd sightline-audit
npm ci
cp .env.example .env
```

在 `.env` 中设置 `AUDIT_PACKAGE_DIR`、模型接入和 PostgreSQL 连接。接入其他供应商时，填写对应的地址、协议、模型名和密钥。Windows 可用 Git Bash 执行 `./run.sh`，或在 PowerShell 使用 `node --env-file=.env src/cli.ts` 加同样的子命令和参数。

### 五类标准命令

```bash
KIT='/absolute/path/to/O2_AI商品审核官_资料包'
export AUDIT_PACKAGE_DIR="$KIT"
INPUT="$KIT/03_公开开发集/inputs/audit_inputs.jsonl"
ANNO="$KIT/03_公开开发集/标注样例/inputs"
GOLD="$KIT/03_公开开发集/references/audit_gold.jsonl"

mkdir -p var
cat "$KIT/01_规则包/基础规则版本.jsonl" \
    "$KIT/01_规则包/进阶规则60条.jsonl" > var/rules.jsonl
./run.sh build --rules var/rules.jsonl \
  --config "$KIT/04_最小对接样例/config.json" --out var/artifacts
./run.sh infer --input "$INPUT" --artifacts var/artifacts --out var/predictions.jsonl
./run.sh annotate --input "$ANNO/tasks.jsonl" --targets "$ANNO/targets.jsonl" \
  --artifacts var/artifacts --out var/annotations.jsonl
./run.sh iterate --base var/artifacts --feedback var/feedback.json \
  --input "$INPUT" --out var/candidate
./run.sh evaluate --plugin quality --inputs "$INPUT" --outputs var/predictions.jsonl \
  --references "$GOLD" --out var/quality.json
./run.sh evaluate --plugin evidence --inputs "$INPUT" --outputs var/predictions.jsonl \
  --references "$GOLD" --out var/evidence.json
```

修订反馈可从资料包的 `04_最小对接样例/feedback.example.json` 开始填写。将 `base_artifact_sha256` 设为 `build` 输出的 `digest`，并填写本次输入对应的审核单元编号。

### 启动工作台

```bash
./run.sh invite-operator --username 运营账号
npm run web -- --input "$INPUT" --artifacts var/artifacts
```

打开员工或管理员入口。管理员可在「服务配置 → 模型接入」添加模型并测试连接。桌面入口使用 `npm run desktop -- --input "$INPUT" --artifacts var/artifacts`。

[员工工作台](http://127.0.0.1:8792/login) · [管理控制台](http://127.0.0.1:8792/admin/login)

如需用容器启动数据库，先设置 `O2_DB_PASSWORD`，并在 `.env` 中填入相同的密码。

```bash
docker run --name o2-postgres -d -p 127.0.0.1:55432:5432 \
  -e POSTGRES_USER=shein_o2_app -e POSTGRES_DB=shein_o2_audit \
  -e "POSTGRES_PASSWORD=${O2_DB_PASSWORD:?请设置数据库密码}" \
  -v o2-postgres-data:/var/lib/postgresql/data postgres:16
```

### Docker 离线自检

下面用官方最小样例检查五类命令和输出格式。容器断网运行，推理和标注记录模型未接入的状态。

```bash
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
```

### 自动化测试

```bash
npm run typecheck
npm test
AUDIT_PRODUCT_ACCEPTANCE=1 node --env-file-if-exists=.env --test test/product-acceptance.test.ts
python3 -B "$KIT/04_最小对接样例/smoke.py"
```

第三方依赖、模型服务与摄影来源见 [第三方组件与素材声明](THIRD_PARTY_NOTICES.md)。
