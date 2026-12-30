# 发财对奖簿（Render 版）

4D 马票对奖网页：上传截图（免费文字辨识 Tesseract，在手机浏览器里跑，不用 Claude 额度）、自动对奖、算钱、搜号码和单号、改价钱。

## 部署到 Render

1. 在 Render 按 **New → Blueprint**，选这个 GitHub repo。
2. 它会问两个设定：
   - `APP_PASSWORD`：你自己定的密码，以后打开网页要用这个密码登录。
   - `DATABASE_URL`：资料库的连线网址。可以直接用你其他网页已经在用的 Render Postgres（在那个资料库的 **Connections → Internal Database URL** 复制）。这个网页的资料表都叫 `facai_...`，不会动到其他网页的资料。
3. 等部署好，打开 Render 给的网址（例如 `https://facai-4d.onrender.com`），输入密码就能用。

旧网页的票、成绩和赔率：打开网页后到「历史」页，按「导入旧资料」，选那个 .json 档就会搬进来。旧网页的截图没有搬过来。

## 要注意

- **免费文字辨识可能读错**（例如 8 和 B、0 和 O）。读完会跟票上的 GT 对，对不上会写红字，打开票改就好。
- **「上网找成绩」** 是去 4d13.live 抓，网站改版就可能抓不到，抓到后一定要对一下再保存。
- Render 免费的网页闲置一阵子会睡着，第一次打开要等大约一分钟。
- Render 免费的 Postgres 资料库 30 天后会到期，每个帐户只能有一个免费的。如果用的是免费资料库，到期前要升级，不然资料会被删。

## 本机测试

```
APP_PASSWORD=test node server.js
```
没有 `DATABASE_URL` 时，资料存在 `data/` 文件夹。
