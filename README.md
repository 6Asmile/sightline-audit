<div align="center">
  <a href="https://github.com/6Asmile/sightline-audit">
    <img src="docs/images/sightline-audit.svg" width="460" alt="sightline-audit">
  </a>
  <p><strong>把商品材料交给审核 Agent，从每条结论点回原图。</strong></p>
  <p>
    <a href="#-快速开始"><strong>快速开始</strong></a> ·
    <a href="#-主要功能">主要功能</a> ·
    <a href="#-本地部署">本地部署</a> ·
    <a href="docs/usage.md">使用指南</a> ·
    <a href="https://github.com/6Asmile/sightline-audit/issues">问题反馈</a>
  </p>
  <p>
    <a href="package.json"><img src="https://img.shields.io/badge/Node.js-24-417E38?logo=nodedotjs&amp;logoColor=white" alt="Node.js 24"></a>
    <a href="package.json"><img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript"></a>
    <a href="#-系统架构"><img src="https://img.shields.io/badge/Agent-Pi-6749C9" alt="Pi Agent"></a>
    <a href="#-本地部署"><img src="https://img.shields.io/badge/PostgreSQL-4169E1?logo=postgresql&amp;logoColor=white" alt="PostgreSQL"></a>
  </p>
</div>

<details open>
<summary><b>📕 目录</b></summary>

- [💡 sightline-audit 是什么？](#-sightline-audit-是什么)
- [🎮 快速开始](#-快速开始)
- [🔥 近期更新](#-近期更新)
- [🌟 主要功能](#-主要功能)
- [🔎 系统架构](#-系统架构)
- [🏠 本地部署](#-本地部署)
  - [🐳 用 Docker 启动 PostgreSQL](#-用-docker-启动-postgresql)
  - [🔨 从源码启动工作台](#-从源码启动工作台)
- [📚 技术文档](#-技术文档)
- [🤝 参与贡献](#-参与贡献)

</details>

## 💡 sightline-audit 是什么？

**sightline-audit** 是一款面向商品审核团队的多模态 AI 助手。把包装照片、申报单和检测报告放进同一段对话，告诉它要核对什么。助手会从规则库中查找相关条款，逐页检查材料，把有出入的地方标在原图上。

审核员可以一边看证据一边追问，也可以先存草稿，等供应商补齐材料再继续。运营人员可以把一线反馈带回规则库，看看一条新规定会影响哪些商品。

## 🎮 快速开始

[启动本地工作台](#-本地部署) 后，打开 [审单助手](http://127.0.0.1:8792/login#chat)，上传这份 [商品申报单](web/audit-record-declaration.webp) 和 [检测记录](web/audit-record-measurement.webp)，试着问一句。

> 这两份材料说的是同一个样品吗？帮我核对正面宽度，标出两边的原文。

<div align="center">
  <a href="http://127.0.0.1:8792/product#evidence">
    <img src="docs/images/width-comparison.gif" width="1000" alt="切换商品申报和检测记录，在原页查看宽度 48.0 mm 与 63.0 mm">
  </a>
</div>

两份材料的样品编号相同。申报单写的是 **48.0 mm**，检测记录写的是 **63.0 mm**，实测宽了 **15.0 mm**。打开 [尺寸核对案例](http://127.0.0.1:8792/product#evidence)，点击任一数字查看原页。

## 🔥 近期更新

- [按行复读原图](https://github.com/6Asmile/sightline-audit/pull/31) · 遇到相似的型号或编号，助手可以放大原文再读一次，保留每行文字来自哪份材料、哪一页。
- [在原对话里续办草稿](https://github.com/6Asmile/sightline-audit/pull/29) · 补充信息后，接着上次的审核进度继续核对。
- [从结论查到依据](https://github.com/6Asmile/sightline-audit/pull/28) · 对照审核草稿、规则原句和材料中的具体位置。

## 🌟 主要功能

### 🧭 说清要查什么，助手来找规则

- 直接问「这份证明还有效吗？」或「外箱型号在证书的覆盖范围里吗？」
- 助手结合商品信息查找候选规则，比较适用条件，再选择要读的材料和核对方法。

### 🔍 从细节查到原页

- 放大标签小字，逐行核对容易看错的字母和数字。点击证据编号，打开对应的图片或 PDF 页面。
- 型号、日期、重量、容量和百分比各有对应的核对工具。遇到不同单位，可以换算后再比较。

### 💬 审到一半，随时补充

- 申报信息填错了？在原对话里更正，助手可以沿用已核实的材料，重新检查受影响的项目。
- 需要先过目时，可以要求只留草稿。正式登记后，在「审单记录」中查看结论和原图依据。

### 📷 和供应商一起补齐材料

- 选中看不清的那一页，生成中英文补拍要求。
- 收到新图后，并排查看前后两份材料，沿用原先的规则版本重新审核。

### 📚 管理规则的每次变化

- 将审核员的反馈转为规则草稿，逐条比较新旧版本。
- 用历史商品试跑候选版本，查看哪些结论发生了变化，再决定发布或回滚。

<details>
<summary><b>📂 可以上传哪些材料？</b></summary>

| 材料 | 支持的格式 |
| --- | --- |
| 包装、标签与证明 | PNG、JPEG、单帧 WebP、BMP、PDF |
| 申报单与商品清单 | DOCX、XLSX、TXT、Markdown、CSV、TSV、JSON、JSONL、XML、YAML |
| 成批材料 | 文件夹、ZIP、7Z、RAR、TAR、GZ、BZ2、XZ |

</details>

## 🔎 系统架构

sightline-audit 基于 **Pi** 构建。模型根据用户要求和上一步取得的证据决定下一步。一次型号核对可能只需要读两行原文，一次有效期审核还要找到起止日期、核对审核日，再按条款计算。

```mermaid
flowchart TB
    U[审核要求与商品材料] --> A[Pi 审单助手]
    A <-->|检索与比较| R[规则库与历史版本]
    A <-->|读取与定位| V[原图、文字与表格]
    A <-->|计算与核对| C[型号、日期与计量工具]
    A --> D[审核草稿]
    D -->|更正信息或补充材料| A
    D -->|正式登记| H[审单记录与原页证据]
    H -->|反馈条款问题| F[规则修订与发布]
    F --> R
```

<a name="本地部署"></a>

## 🏠 本地部署

**运行环境**　Node.js 24、Python 3、Pillow、Poppler、libarchive、PostgreSQL 16 或 17、Bash。Windows 可使用 Git Bash。

### 🐳 用 Docker 启动 PostgreSQL

已有 PostgreSQL 的用户可直接前往 [从源码启动工作台](#-从源码启动工作台)。首次创建数据库时，在终端输入密码，稍后将同一个密码填入 `.env`。

```bash
read -rsp "设置数据库密码 " POSTGRES_PASSWORD
echo
export POSTGRES_PASSWORD
docker run -d --name sightline-postgres \
  -p 127.0.0.1:55432:5432 \
  -e POSTGRES_USER=shein_o2_app \
  -e POSTGRES_DB=shein_o2_audit \
  -e POSTGRES_PASSWORD \
  -v sightline-pgdata:/var/lib/postgresql/data \
  postgres:17-alpine
unset POSTGRES_PASSWORD
```

检查数据库是否已启动。

```bash
docker exec sightline-postgres pg_isready -U shein_o2_app -d shein_o2_audit
```

### 🔨 从源码启动工作台

1. **下载源码，安装依赖。**

   ```bash
   git clone https://github.com/6Asmile/sightline-audit.git
   cd sightline-audit
   npm ci
   cp -n .env.example .env
   ```

2. **打开根目录的 `.env`，配置数据库与资料包。**

   | 配置项 | 填写内容 |
   | --- | --- |
   | `PGPASSWORD` | 上一步设置的数据库密码 |
   | `PGHOST`、`PGPORT`、`PGUSER`、`PGDATABASE` | 使用上面的容器时保留模板默认值。已有数据库请填写实际连接信息。 |
   | `AUDIT_PACKAGE_DIR` | SHEIN O2 资料包解压后的根目录，包含 `01_规则包`、`03_公开开发集` 和 `04_最小对接样例` |
   | `DASHSCOPE_API_KEY` | 使用默认百炼模型时填写。其他模型可在管理端配置。 |

   对照 [配置模板](.env.example) 填写后，运行环境检查。

   ```bash
   ./run.sh doctor
   ```

   > 💡 只想浏览工作台？配置好数据库后，跳到第 4 步，把启动命令换成 `npm run web`。加载示例商品和规则库时再填写资料包路径。

3. **构建规则库。** 在同一个终端中合并基础规则与进阶规则。

   ```bash
   KIT="$(node --env-file=.env -p 'process.env.AUDIT_PACKAGE_DIR')"
   INPUT="$KIT/03_公开开发集/inputs/audit_inputs.jsonl"
   mkdir -p var
   cat "$KIT/01_规则包/基础规则版本.jsonl" \
       "$KIT/01_规则包/进阶规则60条.jsonl" > var/rules.jsonl
   ./run.sh build --rules var/rules.jsonl \
     --config "$KIT/04_最小对接样例/config.json" --out var/artifacts
   ```

4. **启动工作台。** 首次注册管理员时，将 `audit-admin` 换成你的账号名，生成邀请码。

   ```bash
   ./run.sh invite-operator --username audit-admin
   ```

   启动服务并载入示例商品。

   ```bash
   npm run web -- --input "$INPUT" --artifacts var/artifacts
   ```

5. **接入模型，开始审单。**

   - 打开 [管理端](http://127.0.0.1:8792/admin/login)，在 15 分钟内用刚才的账号名和邀请码注册。
   - 前往「设置 → 服务配置 → 模型接入」，选择支持看图和工具调用的模型，测试连接后启用。
   - 登录 [员工端](http://127.0.0.1:8792/login)，在「审单助手」上传材料，或从「待审工作台」挑选示例商品。

   > 默认端口为 `8792`。如需修改，在 `.env` 中设置 `AUDIT_WEB_PORT`，重启后使用新端口访问。

## 📚 技术文档

- [批量审核商品](docs/usage.md#审核商品) · [标注原图证据](docs/usage.md#标注原图证据)
- [根据反馈修订规则](docs/usage.md#根据反馈修订规则) · [评估审核结论与原图依据](docs/usage.md#查看结论和证据质量)
- [Docker 容器自检](docs/usage.md#容器自检) · [桌面客户端](docs/usage.md#桌面客户端)
- [开发与测试](docs/usage.md#开发与测试) · [第三方组件与素材](THIRD_PARTY_NOTICES.md)

## 🤝 参与贡献

欢迎在 [Issues](https://github.com/6Asmile/sightline-audit/issues) 分享商品审核中遇到的问题。说明要核对的内容、预期结果以及实际看到的差异。附图时请使用脱敏样例。

想直接改进代码？从 [开发与测试](docs/usage.md#开发与测试) 开始，完成后提交 [Pull Request](https://github.com/6Asmile/sightline-audit/pulls)。
