# O2 审核 Agent

O2 审核 Agent 根据指定版本的规则核对商品申报、包装照片、附签及证明文件，给出通过、驳回或不确定，并将证据定位到原始材料、页码和区域。

<img src="web/audit-glass.jpg" alt="O2 审核 Agent 主视觉" width="820">

## 主要功能

- **图文审核**支持 PNG、JPEG 和 PDF 源页。视觉模型处理版面和材料关系，OCR 辅读字段和坐标。型号、日期、计量单位等可精确比较的字段由程序核验。
- **规则版本**从规则原文构建可执行产物，按规则编号和版本选择。支持教师反馈、候选比较、激活和回滚。
- **审核与观测**提供批量构建、规则草稿、材料预览和会话式运行链路。Web、Electron 和命令行共用审核核心。
- **员工 Agent**通过 Pi 会话查找审核单元、读取规则、分析附件和执行审核。支持历史会话、分支、编辑后重发、模型切换和逐次工具授权。

## 快速开始

登录及员工会话空状态的包装实拍由 [Ron Lach](https://www.pexels.com/photo/a-clothing-in-a-box-packaging-9594425/) 拍摄。商品介绍首屏与商品审核使用 [Anna Shvets 的织物测量实拍](https://www.pexels.com/photo/crop-tailor-measuring-piece-of-fabric-in-workshop-5830642/)。审核流程、运行记录和个人中心的实拍分别来自 [Kampus Production](https://www.pexels.com/photo/woman-putting-the-sticker-on-the-box-7289727/)、[Daniel Andraski](https://www.pexels.com/photo/close-up-shot-of-a-person-doing-a-checklist-12234106/) 和 [MART PRODUCTION](https://www.pexels.com/photo/online-business-selling-clothes-7679452/)，按 [Pexels 许可](https://www.pexels.com/license/) 使用。
工作台底纹和产品介绍页的织物实拍来自 [Artem Podrez](https://www.pexels.com/photo/close-up-shot-of-a-beige-textile-7232409/)，使用同一许可。

准备 Node.js 24、Python 3 和百炼 API Key。处理 PDF 时安装 Poppler，运行浏览器端或桌面端时准备 PostgreSQL。

```bash
git clone https://github.com/6Asmile/shein-o2-audit.git
cd shein-o2-audit
npm ci
cp .env.example .env
```

在 `.env` 填写 `DASHSCOPE_API_KEY`、`AUDIT_PACKAGE_DIR` 和 PostgreSQL 连接项。将 `AUDIT_PACKAGE_DIR` 指向解压后的 O2 资料包。百炼兼容接口与原生 OCR 接口使用同一地域。

### 构建规则并启动 Agent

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

打开 [员工登录](http://127.0.0.1:8792/login) 或 [管理员登录](http://127.0.0.1:8792/admin/login)。员工可在登录页下方注册，管理员在独立入口使用与账号绑定的一次性邀请码注册。两种注册均使用图形验证码。Intel Mac 可通过 `npm run db:install` 和 `npm run db:start` 初始化项目数据库。也可在 `.env` 配置已运行的 PostgreSQL。

在 `.env` 填写 `AUDIT_SMTP_*` 发件配置并重启服务后，可在个人中心验证恢复邮箱，再从登录页通过邮箱验证码找回密码。

如需桌面入口，停止 Web 进程后运行 `npm run desktop -- --input "$INPUT" --artifacts var/artifacts`。

在本机项目目录运行 `./run.sh invite-operator --username 管理员账号` 生成 15 分钟有效的一次性邀请码。员工和管理员可分别注册同名账号，独立设置密码和恢复邮箱。旧账号及业务记录继续使用原来的归属标识。运营账号可以在「运营管理 → 员工管理」搜索员工、停用和恢复员工账号，停用只作用于员工入口。`recover-operator` 也返回邀请码，管理员在独立入口完成注册。

### 命令行

```bash
./run.sh infer --input "$INPUT" --artifacts var/artifacts --out var/predictions.jsonl
./run.sh analyze --prompt '整理型号、材料编号和有效期的取证要求'
./run.sh --help
```

| 命令 | 用途 |
| --- | --- |
| `build` | 从规则原文生成版本化产物 |
| `infer` | 批量审核并输出预测和 Trace |
| `annotate` | 提取指定材料页的值、状态和证据区域 |
| `iterate` | 根据反馈生成候选规则版本 |
| `evaluate` | 运行结论质量或证据依据插件 |
| `analyze` / `tui` | 通过 Pi 分析规则并继续会话 |

## 项目结构

| 目录 | 内容 |
| --- | --- |
| `src/` | TypeScript 审核核心、Pi 适配、百炼 OCR、PostgreSQL 与 Agent 服务 |
| `web/` | 浏览器界面与视觉素材 |
| `desktop/` | Electron 桌面入口 |
| `skills/` | Pi 规则分析能力 |
| `scripts/` | 协议与 PostgreSQL 工具 |

项目使用 [Pi SDK](https://github.com/earendil-works/pi) 和 [阿里云百炼](https://www.aliyun.com/product/bailian)。

## 项目记忆

员工可在「项目记忆」搜索生效规则的编号、标题及正文，并从规则详情把编号带入 Pi 会话。Pi 查找新商品的审核规则时读取同一份已发布规则。已按特定版本运行的审核和补件单，可继续追溯当时的规则产物。

管理员可以从规则原文起草更新，也可新建草稿。草稿保存在 PostgreSQL，支持正文搜索、修订历史、删除与恢复。可从待审草稿生成候选，也可在「规则构建」把已完成的构建产物纳入候选。候选以当前生效版本为对照，在「回归与发布」通过公开回归后才允许激活。缺少公开对照样本的候选会保留为待评估。通过门禁并激活的规则会立即进入项目记忆，回滚后目录显示基线，已发布过的版本仍可回查。

## 在员工会话审核上传商品

在员工工作台选择「Agent 会话」，拖入材料或点输入栏的加号，再说明商品、市场和待核要求。Pi 可以在对话内匹配已构建的规则，读取申报字段，使用指定版本审核上传的源页，并返回「我的记录」中的运行编号。没给出的申报条件可以继续在对话里补充。员工已有的预置单元也可以直接指定。

需要补证时，告诉 Pi 哪一页、哪个字段需要补件。Pi 可建立中英补件单。收到回件后，在同一会话上传文件并说明对应工单。复审按工单冻结的规则，用回件替换指定原页，保留其他材料并生成新的运行记录。会话结单需要该回件版本的通过记录且证据引用了回件。员工也可说明原因要求重新补件。

| 用途 | 支持的文件 |
| --- | --- |
| 正式审核及证据回看 | PNG、JPEG、单帧 WebP/BMP、PDF。PDF 默认读取所有页，也可指定页码。 |
| 读取商品申报 | DOCX 正文、XLSX 单元格已有值，以及 UTF-8 的 TXT、Markdown、CSV、TSV、JSON、JSONL、XML、YAML。需要审核文档版式、签章或内嵌照片时，上传 PDF 或原图。 |
| 批量导入 | ZIP、7Z、RAR、TAR、TAR.GZ/BZ2/XZ 和单文件 GZ/BZ2/XZ。可选整个文件夹。解包后可逐项移除，界面提示跳过的成员。 |

每条消息可附 24 份文件。压缩包上限 16 MB、展开的可用材料合计 32 MB、单份材料 8 MB。单次正式审核最多 12 页。请先解密或合并分卷，嵌套材料包需单独上传。解包和 Office 读取使用 Python 3，7Z/RAR 使用系统 libarchive，WebP/BMP 转换使用 Pillow，PDF 使用 Poppler 的 pdfinfo 和 pdftoppm。自然语言工具调度及模型推理需要配置模型密钥。
