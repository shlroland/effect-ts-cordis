# 网页工具接入

1. 新建独立可选包 @etsc/web-tools。web_fetch 仅访问宿主指定的 HTTPS origin，不带凭据，不跟随跳转。权限资源为规范化 URL。网络隔离和 DNS 策略由部署环境提供。
2. 限时流式读取 UTF-8 文本，限制字节数，返回来源和截断标志。web_search 按需注入搜索服务，权限资源为查询文本，校验结果和数量。网页内容和搜索结果均视为外部数据。
3. 用可替换的请求函数离线验证策略、截断、取消及搜索。两项能力通过 Tools 注册，默认不开启，不绑定商业服务或浏览器。

## 真实服务验证

[网页工具实例](../examples/remote-tools/web/profile.toml) 支持 `searchProvider = "mwmbl"`，保留原有自定义搜索函数。运行 `bun run examples/remote-tools/Web.ts` 验证搜索权限、HTTPS 结果及独立网页读取。
