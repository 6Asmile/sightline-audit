# O2 审核 Agent

O2 审核 Agent 根据指定版本的规则核对商品申报、包装照片、附签及证明文件，给出通过、驳回或不确定，并将证据定位到原始材料、页码和区域。

<img src="web/audit-glass.jpg" alt="O2 审核 Agent 主视觉" width="820">

## 主要功能

审核执行器统一为 `pi-agent-2`：从冻结原文开始，通过 11 个注册工具自主读取、核验和提交，最多 50 轮。规则构建不再预编译单条规则程序。原执行代码放在 `audit-fallback.ts`，只在步数耗尽、整单超时或模型服务最终失败后使用；每单 trace 记录是否兜底及原因。

`runtime.ts` 支持注入工具注册表、Pi SessionManager、ContextCompactor 和 MemoryProvider。压缩器使用 Pi 原生上下文钩子，保留原文、引文、证据索引和核查计划；基准评测与盲测强制零记忆。业务工作台按账号、规则及版本隔离记忆。通过 `registerCompactor` / `registerMemoryProvider` 注册 Adapter，或在调用时注入实现。

单次模型请求 90 秒，OCR 工具 30 秒，Python 算法 5 秒，ReAct 整单 360 秒。重试不重放工具，也不额外占用 Agent 轮数。`AUDIT_REACT_FALLBACK=0` 可关闭最终兜底。

`node scripts/react-benchmark.ts public var/新的结果目录` 执行一次公开集评测，目录内的锁文件阻止覆盖和重复运行。结果含纯 ReAct、含兜底两份评分、逐单轨迹、轮数分布、压缩次数及工具分布。使用 `stress` 模式时，只选公开集没有覆盖的规则；这些压测图片由现有脚本生成，与官方隐藏评测集分别说明。

- **图文审核**支持 PNG、JPEG 和 PDF 源页。视觉模型处理版面和材料关系，OCR 辅读字段和坐标。型号、日期、计量单位等可精确比较的字段由程序核验。
- **规则版本**从规则原文构建可执行产物，按规则编号和版本选择。支持教师反馈、候选比较、激活和回滚。
- **审核与观测**提供批量构建、规则草稿、材料预览和会话式运行链路。Web、Electron 和命令行共用审核核心。
- **智能审单**通过 Pi 会话查找审核单元、读取规则、分析附件和执行审核。支持历史会话、分支、编辑后重发、模型切换和逐次工具授权。

## 快速开始

登录及员工会话空状态的包装实拍由 [Ron Lach](https://www.pexels.com/photo/a-clothing-in-a-box-packaging-9594425/) 拍摄。商品介绍首屏与商品审核使用 [Anna Shvets 的织物测量实拍](https://www.pexels.com/photo/crop-tailor-measuring-piece-of-fabric-in-workshop-5830642/)。审核流程、运行记录和个人中心的实拍分别来自 [Kampus Production](https://www.pexels.com/photo/woman-putting-the-sticker-on-the-box-7289727/)、[Daniel Andraski](https://www.pexels.com/photo/close-up-shot-of-a-person-doing-a-checklist-12234106/) 和 [MART PRODUCTION](https://www.pexels.com/photo/online-business-selling-clothes-7679452/)，按 [Pexels 许可](https://www.pexels.com/license/) 使用。
工作台底纹和产品介绍页的织物实拍来自 [Artem Podrez](https://www.pexels.com/photo/close-up-shot-of-a-beige-textile-7232409/)，使用同一许可。

准备 Node.js 24、Python 3 和所选模型供应商的 API Key。Windows 可在 Git Bash 运行下方命令，也可在 PowerShell 使用 `node --env-file=.env src/cli.ts` 加相同子命令和参数。使用 npm ci 按 package-lock.json 安装依赖。Python 环境安装 Pillow，PDF 需要 Poppler 的 pdftoppm 和 pdfinfo，压缩包需要 libarchive。Web 和桌面工作台还需要 PostgreSQL。

```bash
git clone https://github.com/6Asmile/shein-o2-audit.git
cd shein-o2-audit
npm ci
cp .env.example .env
```

在 `.env` 填写 `DASHSCOPE_API_KEY`、`AUDIT_PACKAGE_DIR` 和 PostgreSQL 连接项。将 `AUDIT_PACKAGE_DIR` 指向解压后的 O2 资料包。百炼兼容接口与原生 OCR 接口使用同一地域。

### 构建规则并启动工作台

```bash
KIT='/absolute/path/to/O2_AI商品审核官_资料包'
export AUDIT_PACKAGE_DIR="$KIT"
INPUT="$KIT/03_公开开发集/inputs/audit_inputs.jsonl"

mkdir -p var
cat "$KIT/01_规则包/基础规则版本.jsonl" \
    "$KIT/01_规则包/进阶规则60条.jsonl" > var/rules.jsonl

./run.sh build --rules var/rules.jsonl \
  --config "$KIT/04_最小对接样例/config.json" --out var/artifacts
npm run web -- --input "$INPUT" --artifacts var/artifacts
```

本地预览统一使用 [8792 产品首页](http://127.0.0.1:8792/)。浏览器打开本机页面时会自动替换修改过的 CSS，HTML 或已加载的 JavaScript 变动时会刷新当前地址。

打开 [员工登录](http://127.0.0.1:8792/login) 或 [管理员登录](http://127.0.0.1:8792/admin/login)。员工可在登录页下方注册，管理员在独立入口使用与账号绑定的一次性邀请码注册。两种注册均使用图形验证码。可用本机 PostgreSQL，也可运行下方 Docker 数据库。项目内数据库脚本支持 Intel Mac，入口为 `npm run db:install`、`npm run db:start`、`npm run db:status` 和 `npm run db:stop`。

管理端可在「设置 → 服务配置 → 模型接入」分别保存百炼北京／新加坡、OpenAI、DeepSeek、智谱 GLM 和自建中转站。可直接用表单草稿测试聊天接口。自建中转站可拉取模型列表，或手动填写模型 ID 和视觉／文本能力。更改接口地址后需为新地址填写密钥。

工作台审单默认使用当前供应商的模型。复跑历史产物时可勾选「审单遵循规则产物固定模型 ID」。OCR 可单独指定供应商，自动模式优先使用已配置的百炼原生 OCR，否则使用视觉模型。员工可在会话工具栏选择已配置的供应商和具体模型。CLI 优先使用标准环境变量。没有配置环境密钥时，五类命令可复用工作台当前保存的模型配置。

DeepSeek 默认使用所选视觉模型识别文字和坐标。2026-12-05 用同一张公开样本原页验证原生 OCR 时，`text_recognition` 返回的文字没有坐标框，`rich_layout_recognition` 的页文本为空。显式选择原生 OCR 时，仅登记响应实际提供的坐标。已配置视觉回退的自动模式会在原生响应无法解析时切换，并在运行轨迹中记录原因。

使用 Docker 运行 PostgreSQL 时，将 `.env` 的连接项设为 127.0.0.1、55432、shein_o2_app 和 shein_o2_audit，并让示例里的密码与 `PGPASSWORD` 一致。

```bash
docker run --name o2-postgres -d -p 127.0.0.1:55432:5432 \
  -e POSTGRES_USER=shein_o2_app -e POSTGRES_DB=shein_o2_audit \
  -e "POSTGRES_PASSWORD=${O2_DB_PASSWORD:?请设置数据库密码}" \
  -v o2-postgres-data:/var/lib/postgresql/data postgres:16
docker start o2-postgres
docker stop o2-postgres
```

在「服务配置 → 执行参数」查看或调整估算费率。`.env.example` 自带百炼华北2首档人民币费率，默认配置按已识别模型和实际 Token 计量展示估算成本。自定义接入点应填写对应费率。

在 `.env` 填写 `AUDIT_SMTP_*` 发件配置并重启服务后，可在个人中心验证恢复邮箱，再从登录页通过邮箱验证码找回密码。

如需桌面入口，停止 Web 进程后运行 `npm run desktop -- --input "$INPUT" --artifacts var/artifacts`。

在本机项目目录运行 `./run.sh invite-operator --username 管理员账号` 生成 15 分钟有效的一次性邀请码。员工和管理员可分别注册同名账号，独立设置密码和恢复邮箱。旧账号及业务记录继续使用原来的归属标识。运营账号可以在「运营管理 → 员工管理」搜索员工、停用和恢复员工账号，停用只作用于员工入口。`recover-operator` 也返回邀请码，管理员在独立入口完成注册。

### 五类命令

下方使用前面构建的 `var/artifacts`。反馈包的基线哈希取 build 输出的 `digest`，反馈中的商品编号来自当前输入。

使用 OpenAI 时，把 `OPENAI_API_KEY` 设置在本地环境或 `.env` 中，再按以下配置从 `build` 开始执行。相同的模型配置适用于后续四类命令。

```bash
export OPENAI_BASE_URL=https://api.openai.com/v1
export AUDIT_MODEL_PROTOCOL=openai_responses
export AUDIT_MODEL_AUTH_HEADER=bearer
export AUDIT_VISION_MODEL=gpt-6-luna AUDIT_RULE_MODEL=gpt-6-luna
export AUDIT_OCR_ADAPTER=vision AUDIT_OCR_MODEL=gpt-6-luna
```

`AUDIT_MODEL_PROTOCOL` 也支持 `openai_chat` 和 `anthropic_messages`。DeepSeek 可用 `OPENAI_BASE_URL=https://api.deepseek.com/v1`、`openai_chat` 和 `deepseek-flash`，并使用该供应商的密钥。`AUDIT_OCR_ADAPTER` 接受 `auto`、`vision`、`dashscope_native` 和 `deepseek_native`。`AUDIT_MODEL_AUTH_HEADER` 接受 `bearer` 或 `x-api-key`，可留空采用协议默认值。

```bash
./run.sh infer --input "$INPUT" --artifacts var/artifacts --out var/predictions.jsonl
ANNO="$KIT/03_公开开发集/标注样例/inputs"
GOLD="$KIT/03_公开开发集/references/audit_gold.jsonl"

./run.sh annotate --input "$ANNO/tasks.jsonl" --targets "$ANNO/targets.jsonl" \
  --artifacts var/artifacts --out var/annotations.jsonl
./run.sh iterate --base var/artifacts --feedback var/feedback.json \
  --input "$INPUT" --out var/candidate
./run.sh evaluate --plugin quality --inputs "$INPUT" --outputs var/predictions.jsonl \
  --references "$GOLD" --out var/quality.json
./run.sh evaluate --plugin evidence --inputs "$INPUT" --outputs var/predictions.jsonl \
  --references "$GOLD" --out var/evidence.json
```

| 命令 | 用途 |
| --- | --- |
| `build` | 从规则原文生成分离的 SOP、建设 policy、共享能力依赖和建设台账 |
| `infer` | 批量审核并输出预测和 Trace |
| `annotate` | 提取指定材料页的值、状态和证据区域 |
| `iterate` | 根据反馈生成候选规则版本 |
| `evaluate` | 运行结论质量或证据依据插件 |
| `analyze` / `tui` | 通过 Pi 分析规则并继续会话 |

### Docker 与验收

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

这组离线命令检查五个入口和文件契约。infer 和 annotate 输出模型未配置的诊断，evaluate 使用公开参考输出核对评分接口。联网运行时提供所选供应商的密钥、协议、接入点与模型 ID。

```bash
npm run typecheck
npm test
AUDIT_PRODUCT_REAL=1 npm test
python3 "$KIT/04_最小对接样例/smoke.py"
node --env-file-if-exists=.env scripts/public-benchmark.ts var/public-benchmark-acceptance
```

归档完整构建目录。`artifact_manifest.json` 指向 `policy/`，每条建设策略绑定 `sop/` 中的结构化核验计划和 `engine/` 中的能力依赖。`build-traces/` 保存构建耗时、引用和摘要，`build_ledger.csv` 记录进阶规则建设结果。坏行写入 `build_errors.json`，有效规则继续构建。调整能力版本可在配置加入 `capability_versions`，用 `build --previous var/artifacts --out var/artifacts-next` 建立新快照。变更会沿能力依赖传递到规则摘要，无关规则复用原产物和构建记录。独立重建的耗时记录可不同，规则产物摘要仍可复现。

公开验收脚本输出 60 条进阶规则台账、预测及链路、标注、结论质量与证据复核文件。评估插件为 `quality` 与 `evidence`。

## 项目结构

| 目录 | 内容 |
| --- | --- |
| `src/` | TypeScript 审核核心、Pi 适配、百炼 OCR、PostgreSQL 与 Agent 服务 |
| `web/` | 浏览器界面与视觉素材 |
| `desktop/` | Electron 桌面入口 |
| `skills/` | Pi 规则分析能力 |
| `scripts/` | 协议与 PostgreSQL 工具 |

项目使用 [Pi SDK](https://github.com/earendil-works/pi) 和 [阿里云百炼](https://www.aliyun.com/product/bailian)。

## 合规规则库与版本发布

员工在「合规规则库」可按编号、标题或正文查找规则，并把规则带入「智能审单」。审核和供应商补拍记录保留当时使用的规则版本。

管理员可以在「规则管理」新建和维护草稿，从待审草稿或解析完成的产物创建候选。「规则导入与解析」提供 60 条规则的建设台账和能力变更影响范围。「版本发布」支持上传任务 JSONL、对应材料 ZIP 与标注 JSONL，执行聚焦或全量校验，比较预测和证据。通过门禁后可激活，历史版本可查看和回滚。

## 在员工会话审核上传商品

打开「智能审单」，点「审一件新商品」选择照片或文件，也可以直接把材料拖入对话，再说明商品和销售市场。Pi 会查找适用规则，提示还缺哪些资料。出结论后可点开原页查看依据，在「商品清单」跟进审核和补拍进度。

需要补证时，告诉 Pi 哪一页、哪个字段需要补件。Pi 可建立中英补件单。收到回件后，在同一会话上传文件并说明对应工单。复审按工单冻结的规则，用回件替换指定原页，保留其他材料并生成新的运行记录。中英话术生成后为待发送，发给供应商后可标记已发送。如果复审引用了本次回件并给出明确的通过或驳回结论，员工即可结束补拍。员工也可说明原因要求重新补件。

| 用途 | 支持的文件 |
| --- | --- |
| 正式审核及证据回看 | PNG、JPEG、单帧 WebP/BMP、PDF。PDF 默认读取所有页，也可指定页码。 |
| 读取商品申报 | DOCX 正文、XLSX 单元格已有值，以及 UTF-8 的 TXT、Markdown、CSV、TSV、JSON、JSONL、XML、YAML。需要审核文档版式、签章或内嵌照片时，上传 PDF 或原图。 |
| 批量导入 | ZIP、7Z、RAR、TAR、TAR.GZ/BZ2/XZ 和单文件 GZ/BZ2/XZ。可选整个文件夹。解包后可逐项移除，界面提示跳过的成员。 |

每条消息可附 24 份文件。压缩包上限 16 MB、展开的可用材料合计 32 MB、单份材料 8 MB。会话上传后的单次材料审核支持 12 页，CLI infer 按页处理任务清单。请先解密或合并分卷，嵌套材料包需单独上传。解包和 Office 读取使用 Python 3，7Z/RAR 使用系统 libarchive，WebP/BMP 转换使用 Pillow，PDF 使用 Poppler 的 pdfinfo 和 pdftoppm。自然语言工具调度及模型推理需要配置模型密钥。
