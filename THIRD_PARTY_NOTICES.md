# 第三方组件与素材声明

参赛队伍 Nebula 由 1 名成员组成。提交包随项目记录第三方来源和许可证，依赖通过各自的安装渠道获取，项目及其素材按下列许可和服务条款使用。

## npm 依赖

| 组件 | 用途 | 许可 |
| --- | --- | --- |
| `@earendil-works/pi-agent-core`、`pi-ai`、`pi-coding-agent`、`pi-tui` 1.6.0 | 智能体运行、模型接入与会话 | MIT |
| `ajv` 8.20.0 | 数据契约校验 | MIT |
| `pg` 8.23.1 | PostgreSQL 访问 | MIT |
| `nodemailer` 10.6.1 | 邮件通知与邮箱验证 | MIT-0 |
| `@types/node` 24.19.2、`@types/pg` 8.23.1 | TypeScript 类型声明 | MIT |
| `electron` 45.4.1、`electron-builder` 26.18.0 | 桌面应用与打包 | MIT |
| `typescript` 5.9.3 | 类型检查 | Apache-2.0 |

完整版本和传递依赖见 [依赖锁文件](package-lock.json)。发布依赖二进制时随对应发行物保留许可证与版权声明。

## 运行与制图工具

| 工具 | 用途 | 许可 |
| --- | --- | --- |
| [Node.js](https://github.com/nodejs/node/blob/main/LICENSE) | 服务与命令行运行 | MIT，发行包附第三方许可 |
| [Python](https://docs.python.org/3/license.html) 与 [Pillow](https://github.com/python-pillow/Pillow/blob/main/LICENSE) | 材料处理与图像转换 | PSF License、MIT-CMU |
| [PostgreSQL](https://www.postgresql.org/about/licence/) | 规则、会话与审核记录存储 | PostgreSQL License |
| [libarchive](https://github.com/libarchive/libarchive/blob/master/COPYING) | 压缩包读取 | BSD 系许可及组件声明 |
| [Poppler](https://gitlab.freedesktop.org/poppler/poppler/-/blob/master/COPYING) | 通过独立命令读取 PDF 页数与渲染页面 | GPL-2.0-or-later |
| [Playwright](https://github.com/microsoft/playwright/blob/main/LICENSE) 与 [Mermaid](https://github.com/mermaid-js/mermaid/blob/develop/LICENSE) | 截图、图表和报告渲染 | Apache-2.0、MIT |

## 模型服务

项目通过供应商 API 使用预训练模型，涵盖 OpenAI 兼容接入的 `gpt-6-luna`、DeepSeek 的 `deepseek-flash`、阿里云百炼的 Qwen 系列与文档识字服务。模型接入按对应供应商服务条款使用，由评审环境填写所选接口的接入信息。提交物包含程序和已生成的评估结果。

## 界面摄影

照片用于登录页、产品介绍和工作台配图，按 [Pexels 许可](https://www.pexels.com/license/) 使用。

| 摄影师 | 来源 |
| --- | --- |
| Ron Lach | [服装包装](https://www.pexels.com/photo/a-clothing-in-a-box-packaging-9594425/) |
| Anna Shvets | [织物测量](https://www.pexels.com/photo/crop-tailor-measuring-piece-of-fabric-in-workshop-5830642/) |
| Kampus Production | [订单包装](https://www.pexels.com/photo/woman-putting-the-sticker-on-the-box-7289727/) |
| Daniel Andraski | [清单核对](https://www.pexels.com/photo/close-up-shot-of-a-person-doing-a-checklist-12234106/) |
| MART PRODUCTION | [服装运营工作台](https://www.pexels.com/photo/online-business-selling-clothes-7679452/) |
| Artem Podrez | [织物细节](https://www.pexels.com/photo/close-up-shot-of-a-beige-textile-7232409/) |
