# O2 审核 Agent

O2 审核 Agent 根据指定版本的规则核对商品申报、包装照片、附签及证明文件，给出通过、驳回或不确定，并将证据定位到原始材料、页码和区域。

<img src="web/audit-glass.jpg" alt="O2 审核 Agent 主视觉" width="820">

## 主要功能

- **图文审核**支持 PNG、JPEG 和 PDF 源页。视觉模型处理版面和材料关系，OCR 辅读字段和坐标。型号、日期、计量单位等可精确比较的字段由程序核验。
- **规则版本**从规则原文构建可执行产物，按规则编号和版本选择。支持教师反馈、候选比较、激活和回滚。
- **审核与观测**提供批量构建、规则草稿、材料预览和会话式运行链路。Web、Electron 和命令行共用审核核心。
- **员工 Agent**通过 Pi 会话查找审核单元、读取规则、分析附件和执行审核。支持历史会话、分支、编辑后重发、模型切换和逐次工具授权。

## 快速开始

登录及员工会话空状态的包装实拍由 [Ron Lach](https://www.pexels.com/photo/a-clothing-in-a-box-packaging-9594425/) 拍摄。商品审核、运行记录和个人中心的实拍分别来自 [Kampus Production](https://www.pexels.com/photo/woman-putting-the-sticker-on-the-box-7289727/)、[Daniel Andraski](https://www.pexels.com/photo/close-up-shot-of-a-person-doing-a-checklist-12234106/) 和 [MART PRODUCTION](https://www.pexels.com/photo/online-business-selling-clothes-7679452/)，按 [Pexels 许可](https://www.pexels.com/license/) 使用。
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
