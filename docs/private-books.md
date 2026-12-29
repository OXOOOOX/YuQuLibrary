# 鱼趣私人书籍 v1
独立于 /api/library 音频、转写及本机离线书，API 前缀 /api/books。沿用 currentAccount，Windows 轻读沿用网页登录的内存 Cookie 及匹配 Origin；原生 Authorization: Bearer <已有设备令牌> 无 Origin，网页同源 Cookie，写入必须带匹配 Origin。全部 no-store，按用户隔离，勿记录正文、标题、文件、令牌，HTTPS，不传第三方。不支持旧服务时（404/非 JSON）提示需服务升级，保留其他功能。
- POST /api/books/preview 和 POST /api/books 均为 multipart/form-data。file 部分使用占位 filename=book.txt 或 book.epub，不上传路径；title 必填，去首尾空白后 1–120 UTF-16 单元，单行。确认时重传相同 file 和 title 并增加 previewToken 字符串字段。预览不落库，令牌绑定用户、格式、文件和书名，有效 15 分钟。重复确认/同用户相同文件按原字节去重，即使另取名也保留原名与进度。
- 预览 200 {previewToken,title,format,volumeCount,chapterCount,paragraphCount,chapters}。确认 200 {book,duplicate:boolean}。
- GET /api/books 返回 {books:Book[]}，最多 50 本。Book={id:UUID,contentVersion:string,title,format:"txt"|"epub",volumeCount,chapterCount,paragraphCount,createdAt:ISO字符串,progress:null|Progress}。Progress={chapterIndex,offset,updatedAt:ISO字符串}。
- GET /api/books/{id} 返回 {book,chapters:Chapter[]}。Chapter={path?:Node[],index:number,title:string,volume:string|null,paragraphCount:number}。index 从 0 连续；# 卷名为分组，其下直接存在正文或无章时可成阅读单元；## 章名可自成单元，含空章；无独立正文且有子节时只分组。无标记时识别常见卷章序尾等，否则全文。一个非空行一段。
- GET /api/books/{id}/chapters/{index}?offset=0&limit=50 返回 {chapter:Chapter,offset,paragraphs:string[],nextOffset:number|null}，offset 是章内零基段号，limit 可选 1..100，默认50，按响应体积可提前截断，请以 nextOffset 为准，null 到章末，空章 offset=0 返回 []。GET 无副作用。
- POST /api/books/{id}/progress JSON {chapterIndex,offset} 章内有效段号（空章只能 0），返回 {progress:Progress}，按最后提交保存。POST /api/books/{id}/remove JSON {} 返回 {removed:true}，仅删除当前用户该书及进度。
- 文件最多 12 MiB，请求含包装最多 13 MiB。严格 UTF-8 TXT（BOM 可选），非 DRM EPUB 2/3 UTF-8 XHTML，解压总计 ≤32 MiB、≤2048 条目，不接受加密、危险路径、活动内容与外链资源。最多 3000 阅读单元、150000 段、单段最多 65536 UTF-16 单元。卷章名最长 512 UTF-16 单元，路径深度最多 16、路径 JSON 总计最多 4 MiB。新书私有，既不进入播放/转写也不使用转写额度。
- 错误 {error:{code:string,message:string}}，400 INVALID_INPUT，401 UNAUTHENTICATED，403 ORIGIN_REJECTED，404 BOOK_NOT_FOUND（含非本人），409 PREVIEW_EXPIRED（变化或过期，重新预览），413 BOOK_TOO_LARGE，415 BOOK_FORMAT，422 BOOK_INVALID（含编码、加密或不安全），429 BOOK_LIMIT 或 BOOK_BUSY，503 服务错误。错误文案为中文，客户端可展示；代理错误可能非 JSON。

## 手动下载 v1（Web、Windows、鸿蒙）
- Book 增加 contentVersion:string，固定等于书 id（不可变，每次删除后重导都是新 UUID）。GET /api/books 仅书目及进度，无目录和正文。仅显式点击「下载」后 GET /api/books/{id} 获取目录，再 GET /api/books/{id}/download?chapterIndex=0&offset=0，后续直接使用 next。Cookie 或 Bearer，无需另换登录，no-store。禁止预取，原章节接口继续兼容。
- 200 JSON {contentVersion:string,paragraphs:[{chapterIndex:number,offset:number,text:string}],next:null|{chapterIndex:number,offset:number}}。请求参数均可省略默认 0，按章内零基段号（含本段）跨章连续返回，自动略过空章，最后一页 next=null。最多 2000 段、响应 JSON 小于 2 MiB，完整正文 UTF-8 至多 32 MiB。请求可能少于 2000 段，不能自行推算下一页；按段总数展示进度。空章按目录保留。所有页面共用同一 contentVersion，校验版本、每章段数、连续下标、总段数、next 和结束标记；失败不标为已下载。
- 导入后不自动下载，手动下载完成前仅内存或密文；账号隔离并核对已登录身份，切换/退出/撤销取消并清空解密内容，已下载重开本地解密，进度单独 POST。移除本机副本不得调用云端 remove。缺失服务端书籍密钥或校验失败只影响书籍，503 BOOK_KEY_UNAVAILABLE。

## 多级目录（兼容 v1）
Chapter 增加可选 path:Node[]，从根到本章，**包含本章**。Node={id:string,title:string,kind:"volume"|"part"|"chapter"|"section",index:number}，id 在同书唯一且稳定，作为不透明字符串；相同 id 表示同一目录节点，重名也按 id 区分。index 为零基跳转目标，即自身或第一个后代阅读单元。按 chapters 顺序及 path 逐层首次出现顺序合并。示例如下

```json
[{"id":"a","title":"蓝卷","kind":"volume","index":0},{"id":"b","title":"上部　风铃","kind":"part","index":0},{"id":"c","title":"灯影","kind":"chapter","index":0},{"id":"d","title":"初见","kind":"section","index":0}]
```

- path 仅预览、详情和章页返回。仅分组节点不产生单独的空白页；有独立正文的父章本身也是阅读单元。目录显示路径，正文显示当前阅读单元 title；不重复渲染 part 标题（原样保留在首段，可提到章名前显示一次并保持段号）。TXT # 卷，## 章，### 节，#### 至 ###### 更深层节；各标记后需空格。上/中/下/第某部及可选短标题，紧邻下一 ## 时按卷→部→章分组，文字保留。## 第三部 新航线 这类标题保留完整章名，同时提取第某部为分组，持续至新部、尾声、后记、附录、终章或新卷。EPUB 按 spine、锚点、原生导航层级。
- 缺少 path 的旧服务或本机副本，按连续 volume + index/title 生成简单目录；旧密文书保持原样，读时兼容。版本 contentVersion 和下载协议不变，旧副本无需重下，禁止自动取目录或正文。按视口位置同步 chapterIndex 和 offset，不因相邻预载改变进度。

## 入口与处理范围

在资料库的“书籍”页选择“导入书籍”。选文件和改书名均不会上传。点击“上传并预览”后，服务端只在内存解析，返回目录和统计。请核对目录，再点“确认导入”。取消预览不会保存文件。前后两次上传的字节和书名必须相同。标题与正文只按普通文本显示。网页请求带上当前会话 ID 作为可选的 X-YuQu-Session，防止多标签页登录变化时请求落到另一个身份。服务端以原有凭据鉴权。

TXT 支持 LF、CRLF 和可选 BOM，保留非空行及缩进。显式标记从行首开始，井号后有半角空格。正文中看起来像普通章名的行不会被再次分章。没有任何显式标记时尝试匹配独占一行的中文卷、章、节和序尾标题，无法识别时保留为单篇。非 UTF-8 文件请先转码。最小示例可直接另存为 UTF-8 文本。

```text
# 第一卷 候鸟

上部　暖风
## 第一章 抵达
蓝色的叶子落在船舷上。

### 第一节 码头
早班船还有两分钟靠岸。

# 第二卷 渔港
## 第一章 抵达
港口的钟慢了半拍。
```

EPUB 只支持无保护的标准 ZIP 容器和 UTF-8 XHTML 主文，依据 OPF spine 排序，使用 NCX 或 EPUB 3 nav 目录按锚点分段。没有可用的导航项时按文件组织，提取块级纯文本并合并排版空白。图片、公式、注音样式、交互及原书排版不保证保留。拒绝加密清单（含混淆字体）、不支持的压缩方式、脚本、不安全路径、外部链接、外部资源和自定义 DTD。常见标准公开 DTD 名仅做字符串识别，不解析或访问其地址。无法处理的文件应在预览阶段退出，不尝试解除保护。上传文件从不解压到磁盘，也不交给转写、摘要、问答或外部服务。

## 存储与密钥

- 新增 0021_private_books.sql，只增加 books、book_chapters 和 book_paragraphs，原录音、共享样本、下载任务和转写数据保持原状。书架另限 50 本，每个 Web 进程最多同时处理 2 次上传。保存时锁定用户行并在同一事务内去重和分批入库。删除级联清理个人目录、正文、进度。进度按最后提交覆盖，多个设备同时阅读可能相互覆盖。
- Web 服务启动前，使用可信随机源分别生成专用的 32 字节书籍密钥。通过受保护的运行时秘密配置注入 YUQU_BOOK_KEYS，每项为版本名、英文冒号、无填充 base64url 密钥，以英文逗号连接，最多 8 项。版本名由 1 至 32 个英文字母、数字、下划线或连字符组成。首项用于新写入。勿复用登录密钥，勿置入 NEXT_PUBLIC、源码、构建参数、日志或工单。测试和正式密钥分别生成并备份。预览令牌使用现有服务端登录密钥做独立用途签名。
- Node crypto 通过 HKDF 为用户和用途派生不同密钥，原始文件摘要按用户再做 HMAC。书名、目录路径、卷章名及每段使用独立随机 96 位 IV 的 AES-256-GCM，附加认证数据绑定格式版本、密钥版本、用户、书及字段位置。数据库仅保存相应密文、版本、去重标识和必要的明文关系、格式、计数、时间和位置。服务端可以解密，不能防护已控制应用或密钥的攻击者。
- 轮换前备份所有版本和数据库，并在隔离环境复核还原。先让所有服务实例认识新旧密钥，再把新版本放到首位，保持旧版本及值不变，检查旧书可打开、同文件重试不重复、新书以新版本写入。此版本不自动重加密旧书；只要旧数据或备份还需要读取，就必须保留相应密钥。密钥丢失不能从数据库恢复。配置错误或密文校验失败时停止相关书籍请求，恢复正确密钥前不要覆盖数据，其他资料功能不依赖此配置。
- 浏览器在安全上下文使用 WebCrypto 不可导出 AES-GCM 密钥和 IndexedDB，绑定用户、版本和页位置。每批在内存校验并加密，完成后用单个事务提交目录和正文页。失败、取消、切换账号不会保留半本书。打开已下载副本需在线核对身份和书目。只解密当前阅读窗口与临近页，按视口首段续读。已知撤销、登出或离开阅读界面即清空阅读状态。清除站点数据会丢失本机副本，不影响云端。不同浏览器、用户配置文件和站点来源各有副本。同源脚本或控制本机浏览器配置的攻击者不在此保护范围内。请仅在可信设备使用。
- “移除本机副本”只清除此浏览器的副本。“删除云端书籍”需单独确认，删除云端记录并清理当前副本，不承诺远程擦除其他设备或历史备份。

## 发布与回滚

遵循[部署说明](deployment.md)。本地用 Node 24 和 npm 11，执行 npm ci、npm run check，使用专门的空白 PostgreSQL 测试数据库配置 YUQU_TEST_DATABASE_URL 后执行 npm run test:integration。该命令会重建测试 schema，严禁指向用户正在使用的实例。开发服务另配独立数据库、登录密钥和本地邮件收件箱，先 npm run db:migrate，再 npm run dev。仅监听环回，生产需 HTTPS。

正式发布前检查反向代理允许这两个导入端点接收 13 MiB 请求，不缓存响应、不记录请求体，并检查磁盘缓冲、敏感头脱敏、速率和超时限制。配置独立密钥，按现有停写、备份、隔离恢复演练流程追加迁移，再启用新版 Web。上线前应在正式规格 PostgreSQL 18、512 MiB Web 容器和代理链路验证峰值内存、并发与存储预算。没有新增后台任务。推送 main 会触发部署，需另行授权。

旧客户端继续使用原有资料和转写接口。旧服务缺少书籍 API 时显示升级提示。应用回滚时保留新表、迁移账本、密钥和备份；不得回退已应用的 SQL 或直接删表。自动发布要求镜像内迁移清单与已应用账本前缀匹配，若回到旧应用代码，应制作保留 0021 及既有所有迁移的兼容回滚版本。发生迁移错误遵循运维停写恢复流程。删除服务功能不会自动清除本地副本。

## 验证

- tests/books.test.mjs 和 tests/helpers/books.mjs 在内存生成 TXT、EPUB 2、EPUB 3 小样本，验证自动或显式分层、标题前文字、同名章、部名归属、空章、嵌套导航、锚点、危险文件和展开上限。
- tests/books.integration.test.mjs 使用隔离数据库，检查 Cookie 与 Origin、Bearer、登录失效条件、跨账号拒绝、预览无落库、重复提交、密钥轮换与失败、密文校验、进度、移除及录音数据不变。合成 3 卷 136 节 12,266 段，含空章和 12,132 段的长章，7 次跨章请求逐段比对。
- 浏览器复测时只使用虚构账号和合成文本。登录、导入、刷新和悬停后应无详情、章节和批量下载请求。中途取消或故障后验证 IndexedDB 没有未完成记录，点击重试成功后仅存密文页和不可导出密钥。切换账号、撤销会话、移除本机副本并重开云端。分别在桌面和手机宽度验证同名章、空章、跨卷前后滚动、字号变化、目录展开、锚点和本机重开无额外正文请求。
