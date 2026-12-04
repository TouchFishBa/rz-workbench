# MY DESK 云端版部署

Cloudflare Pages 托管 Web/PWA 静态资源。Supabase 提供认证、业务数据、附件、Realtime 和 `mydesk-agent` Edge Function。SMTP2GO 负责发送 Supabase Auth 的注册验证码、登录验证码和密码重置邮件。

## Supabase 与邮件

1. 在目标 Supabase 项目按文件名顺序应用 `supabase/migrations/` 中的迁移。按 `supabase/config.toml` 部署 `supabase/functions/mydesk-agent`。函数会向 Supabase Auth 校验用户会话。生产可设置 `MYDESK_MODEL_KEY_ENCRYPTION_KEY_BASE64` 为 32 字节随机密钥的 Base64 值。默认由函数使用项目服务密钥派生加密密钥。轮换实际使用的密钥后，受影响的账号需重新保存模型 Key。
2. 在 SMTP2GO 验证发信域名或发件人邮箱，为 MY DESK 创建专用 SMTP 用户，关闭该用户的 Click Tracking。到 Supabase Auth 启用 Custom SMTP，填入已验证的发件人地址、专用 SMTP 用户与密码，并使用 SMTP2GO 提供的服务器地址与 587 端口（STARTTLS）。[SMTP2GO SMTP Relay](https://developers.smtp2go.com/docs/smtp-relay) · [Supabase Custom SMTP](https://supabase.com/docs/guides/auth/auth-smtp)
3. 启用邮箱注册和确认。在 Auth URL Configuration 中将 Site URL 设置为实际发布的 HTTPS 站点根地址。注册确认模板使用 `{{ .Token }}` 显示验证码，用户在 MY DESK 填邮箱与验证码完成验证。
4. 在 **Authentication → Emails → Templates → Magic link or OTP** 使用主题「MYDESK 登录验证码」，正文包含 `<p>请输入登录验证码 <strong>{{ .Token }}</strong>。</p>`。验证码位数在 **Authentication → Sign In / Providers → Email → Email OTP Length** 配置，最短 6 位。[Supabase 邮箱验证码登录](https://supabase.com/docs/guides/auth/auth-email-passwordless) · [验证码长度配置](https://supabase.com/docs/guides/local-development/cli/config#auth.email.otp_length)
5. 重置密码模板使用下面的链接，将域名换成正式网站地址。页面从 URL 片段读取令牌，等用户提交新密码后验证令牌。[Supabase Email Templates](https://supabase.com/docs/guides/auth/auth-email-templates)

```html
<a href="https://mydesk.example.com/#/account/recover?token_hash={{ .TokenHash }}">重置 MY DESK 密码</a>
```

## Cloudflare Pages

从仓库根目录运行 `node scripts/build-cloud.js`，构建环境需要以下变量。

| 变量 | 值 |
| --- | --- |
| `MYDESK_SUPABASE_URL` | Supabase 项目的 HTTPS origin，例如 `https://project-ref.supabase.co` |
| `MYDESK_SUPABASE_PUBLISHABLE_KEY` | Supabase publishable key，兼容旧的 anon 公钥 |
| `MYDESK_CLOUD_OUTPUT_NAME` | 可选。默认 `cloud-web`，正式构建可用 `cloud-web-production`，分别输出到 `dist` 下的同名目录。 |

生成的 `dist/cloud-web/cloud-config.js` 可公开读取。SMTP 凭据、模型密钥加密材料与服务端 Supabase 密钥应通过各自服务的配置保存。构建读取的只有上述两个环境变量与静态资源。

使用 Pages Direct Upload 时上传 `dist/cloud-web` 目录。使用已有 Git 集成的 Pages 项目时，构建命令为 `node scripts/build-cloud.js`，构建输出目录为 `dist/cloud-web`，在对应环境中设置上述公开变量。 [Cloudflare Pages Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/) · [Cloudflare Pages Git integration](https://developers.cloudflare.com/pages/get-started/git-integration/)

## 发布验证

- 从正式 HTTPS 地址打开站点，检查应用清单和 Service Worker 的注册，使用支持 PWA 安装的浏览器完成一次安装。
- 注册测试邮箱，验证注册邮件、密码登录和退出，再从登录页请求验证码，使用邮件中的验证码登录。最后通过邮件完成一次密码重置。
- 用两个独立测试账号检查业务记录、附件与对话的账号隔离。分别测试一份迁移备份的预览、确认导入与导出。
- 在 Windows 本地模式中打开「云端账号」，选择「从 JSON 恢复到本地」并确认合并。用包含重复与冲突记录的备份验证结果。
- 初次联网加载完成后断网重开，确认可加载静态界面并显示云端连接状态。Service Worker 只缓存构建时列明的静态资源，账号认证、数据、附件与模型请求需要网络。
