<div align="center">

# sightline-audit

**把商品申报、实拍图和质检报告放在一起审核，点开每条结论就能看到原图依据。**

[第一次审单](#第一次审单) · [本地启动](#本地启动) · [批量审核](#批量审核) · [Docker 自检](#docker-自检) · [开发与测试](#开发与测试)

</div>

## 第一次审单

> 这款商品的包装宽度和申报的一样吗？帮我核一下，告诉我差在哪一页。

在「审单助手」里上传申报单和检测报告，像跟同事交代工作一样说出要查什么。助手会从规则库里查找适用条款，读取材料，核对数字和单位，再把结论与出处放在一起。

| 商品申报 · 第 1 页 | 检测结果 · 第 2 页 |
| :---: | :---: |
| [<img src="web/audit-record-declaration.webp" width="250" alt="申报单上的正面宽度">](web/audit-record-declaration.webp) | [<img src="web/audit-record-measurement.webp" width="250" alt="检测报告中的实测宽度">](web/audit-record-measurement.webp) |
| 申报宽度 **48.0 mm** | 实测宽度 **63.0 mm** |

两份材料相差 **15.0 mm**。在工作台点证据编号，可以直接查看数字在原页上的位置。想知道判定依据，再点开对应的规则原文。

### 还可以这样用

- **有几份材料要比对**　把包装、附签和证明一起上传，核对同一型号在不同文件里的规格、批次和有效期。
- **审核中途收到更正**　在原对话补充新信息，继续核对受影响的内容。只想先看结果时，可以让助手保留草稿。
- **照片看不清**　从问题页发起供应商补拍，生成中英双语说明。收到新图后，并排查看新旧材料，再按原规则复核。
- **规则更新了**　在管理端对比新旧条文和历史商品的审核结果，决定是否发布新版本。需要时可以回滚。

<details>
<summary><strong>支持哪些材料？</strong></summary>

| 材料 | 可上传格式 |
| --- | --- |
| 商品照片与证明 | PNG、JPEG、单帧 WebP、BMP、PDF |
| 商品申报 | DOCX、XLSX、TXT、Markdown、CSV、TSV、JSON、JSONL、XML、YAML |
| 批量材料 | 文件夹、ZIP、7Z、RAR、TAR、GZ、BZ2、XZ |

</details>

## 本地启动

准备 Node.js 24、Python 3、Pillow、Poppler、libarchive 和 PostgreSQL 16。示例使用 Bash，Windows 可使用 Git Bash。请先解压 O2 资料包，后续命令在同一个终端中执行。

### 1. 安装项目

```bash
git clone https://github.com/6Asmile/sightline-audit.git
cd sightline-audit
npm ci
cp .env.example .env
```

### 2. 连接数据库与模型

已有 PostgreSQL 可以直接使用。也可以用 Docker 启动一个本地数据库。

```bash
read -rsp "数据库密码 " O2_DB_PASSWORD
echo
docker run --name o2-postgres -d -p 127.0.0.1:55432:5432 \
  -e POSTGRES_USER=shein_o2_app -e POSTGRES_DB=shein_o2_audit \
  -e "POSTGRES_PASSWORD=${O2_DB_PASSWORD:?请设置数据库密码}" \
  -v o2-postgres-data:/var/lib/postgresql/data postgres:16
```

打开 [配置模板](.env.example) 对照填写根目录的 `.env`。

| 配置项 | 填写内容 |
| --- | --- |
| `AUDIT_PACKAGE_DIR` | 解压后的资料包根目录，里面应有 `01_规则包` 和 `03_公开开发集` |
| `PGHOST`、`PGPORT`、`PGDATABASE`、`PGUSER`、`PGPASSWORD` | 数据库连接信息。使用上面的容器时，只需把密码填入 `PGPASSWORD` |
| `DASHSCOPE_API_KEY` | 使用模板默认的百炼模型时填写。其他供应商可在管理端添加 |

```bash
./run.sh doctor
```

### 3. 导入规则与示例商品

读取刚才设置的资料包路径，把基础规则与进阶规则合并，构建工作台使用的规则库。

```bash
KIT="$(node --env-file=.env -p 'process.env.AUDIT_PACKAGE_DIR')"
INPUT="$KIT/03_公开开发集/inputs/audit_inputs.jsonl"
mkdir -p var
cat "$KIT/01_规则包/基础规则版本.jsonl" \
    "$KIT/01_规则包/进阶规则60条.jsonl" > var/rules.jsonl

./run.sh build --rules var/rules.jsonl \
  --config "$KIT/04_最小对接样例/config.json" --out var/artifacts
```

### 4. 启动工作台

首次使用时，把 `audit-admin` 换成你的管理账号名，生成邀请码并保存。

```bash
./run.sh invite-operator --username audit-admin
npm run web -- --input "$INPUT" --artifacts var/artifacts
```

1. 打开 [管理端](http://127.0.0.1:8792/admin/login)，用刚才的账号名和邀请码注册。
2. 在「设置 → 服务配置 → 模型接入」选择供应商，填写模型名、地址和密钥，测试连接后启用。
3. 打开 [员工工作台](http://127.0.0.1:8792/login)，进入「审单助手」上传材料，或从「待审工作台」选择一件商品。

想先看看界面，可以打开 [产品介绍](http://127.0.0.1:8792/product)。如果修改了 `AUDIT_WEB_PORT`，请将链接中的端口换成对应值。

## 批量审核

沿用本地启动时设置的资料包路径和规则库。整批审核会调用已配置的模型。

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

## Docker 自检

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

## 开发与测试

要打开桌面客户端，请在项目根目录运行以下命令。

```bash
npm run desktop -- --input "$INPUT" --artifacts var/artifacts
```

运行项目测试和资料包自带的示例。

```bash
npm run typecheck
npm test
AUDIT_PRODUCT_ACCEPTANCE=1 node --env-file-if-exists=.env --test test/product-acceptance.test.ts
python3 -B "$KIT/04_最小对接样例/smoke.py"
```

第三方依赖、模型服务与摄影来源见 [第三方组件与素材声明](THIRD_PARTY_NOTICES.md)。
