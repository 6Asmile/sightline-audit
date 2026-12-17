<div align="center">

# sightline-audit

**商品审核助手，帮你从包装、申报单和检测报告中找出差异，把每条依据标回原图。**

[快速上手](#快速上手) · [主要功能](#主要功能) · [工作原理](#工作原理) · [本地部署](#本地部署) · [使用指南](docs/usage.md)

</div>

## 快速上手

同一件商品，申报单和检测报告各写了一个宽度。哪一个对不上？

在「审单助手」里上传两份材料，直接提问。

> 帮我核对包装正面的宽度。两边各写了多少？把原图位置也标出来。

| 商品申报 · 第 1 页 | 检测结果 · 第 2 页 |
| :---: | :---: |
| [<img src="web/audit-record-declaration.webp" width="250" alt="申报单上的正面宽度">](web/audit-record-declaration.webp) | [<img src="web/audit-record-measurement.webp" width="250" alt="检测报告中的实测宽度">](web/audit-record-measurement.webp) |
| 申报宽度 **48.0 mm** | 实测宽度 **63.0 mm** |

这两页上的数字相差 **15.0 mm**。点开证据编号，工作台会定位到原页，方便你核对数字、单位和对应的商品型号。

第一次使用？先[启动本地工作台](#本地部署)，再打开[员工端](http://127.0.0.1:8792/login)。

## 主要功能

### 🔎 说清要查什么，助手来找规则

上传商品材料，告诉助手你关心的是型号、规格、批次还是有效期。它会从规则库查找相关条款，比较适用条件，按需要放大图片、读取文字或换算单位。你可以直接对照原图、规则原句和审核结论。

### 📝 审到一半，也能改口

> 申报高度我填错了，改成 104 厘米。重新核一下，先给我看草稿。

在原会话里补充信息，助手可以沿用已经核实的材料，重新检查受影响的部分。审核目标变了，也可以重新选规。需要正式登记时，在审单记录中查看最终结果。

### 📷 把补拍要求发给供应商

从有疑问的原页发起补拍，生成中英文说明。收到新图后，把两张图放在一起看，沿用原规则版本重新审核。

### 📚 看清一条规则改了什么

运营人员可以把员工反馈转成规则草稿，比较新旧条文，再用历史商品查看哪些结论发生变化。选定版本后发布，必要时回滚。

<details>
<summary><strong>支持哪些材料？</strong></summary>

| 材料 | 可上传格式 |
| --- | --- |
| 商品照片与证明 | PNG、JPEG、单帧 WebP、BMP、PDF |
| 商品申报 | DOCX、XLSX、TXT、Markdown、CSV、TSV、JSON、JSONL、XML、YAML |
| 批量材料 | 文件夹、ZIP、7Z、RAR、TAR、GZ、BZ2、XZ |

</details>

## 工作原理

sightline-audit 基于 Pi 构建。助手根据用户要求和每次核对的结果决定下一步。遇到数字比较时，它可以调用计算工具。需要查历史记录或补拍进度时，再加载相应的工具。

```mermaid
flowchart LR
    A[用户要求与商品材料] --> B[审单助手]
    B <-->|查找与比较| C[规则库]
    B <-->|查看与核实| D[原图与计算工具]
    B --> E[审核草稿]
    E -->|补充材料或更正信息| B
    E -->|确认登记| F[审单记录与原图证据]
```

## 本地部署

**运行环境**　Node.js 24、Python 3、Pillow、Poppler、libarchive、PostgreSQL 16 或 17、Bash。

准备好解压后的 SHEIN O2 资料包，在同一个终端中完成以下步骤。Windows 用户可使用 Git Bash。

### 1. 获取源码

```bash
git clone https://github.com/6Asmile/sightline-audit.git
cd sightline-audit
npm ci
cp -n .env.example .env
```

### 2. 配置数据库和模型

已有 PostgreSQL 可直接填写连接信息。也可以用 Docker 启动本地数据库，按提示设置密码。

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

等数据库启动后，检查配置。

```bash
./run.sh doctor
```

确认输出中 `package_configured` 和 `postgres.reachable` 都为 `true`。如果稍后在管理端配置模型，可以先继续启动。

### 3. 准备规则和示例商品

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

首次启动时，先为管理员生成邀请码。将 `audit-admin` 换成你要注册的账号名。

```bash
./run.sh invite-operator --username audit-admin
npm run web -- --input "$INPUT" --artifacts var/artifacts
```

1. 打开[管理端](http://127.0.0.1:8792/admin/login)，用刚才的账号名和邀请码注册。邀请码有效期为 15 分钟。
2. 在「设置 → 服务配置 → 模型接入」选择供应商，测试连接后启用。
3. 打开[员工端](http://127.0.0.1:8792/login)，注册并登录。进入「审单助手」上传材料，或从「待审工作台」选择示例商品。

默认端口为 `8792`，可在 `.env` 中修改 `AUDIT_WEB_PORT`。服务启动后也可以直接浏览[产品介绍](http://127.0.0.1:8792/product)。

## 使用指南

- [批量审核、原图标注、修订规则与评估结果](docs/usage.md#批量审核)
- [Docker 容器自检](docs/usage.md#容器自检)
- [桌面客户端](docs/usage.md#桌面客户端)
- [开发与测试](docs/usage.md#开发与测试)
- [第三方组件与素材声明](THIRD_PARTY_NOTICES.md)
