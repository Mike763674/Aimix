(function(root,factory){'use strict';const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;root.AImixDownloadPage=api;if(root.document)api.mount(root.document,root.window||root);})(globalThis,function(){
  'use strict';
  const mounted=new WeakMap(), TOKEN=/^[A-Za-z0-9_-]{43}$/;
  // The two checks are small JSON answers. The claim is the whole installation
  // package and uses up the one-time link: on a slow mobile connection it gets
  // enough time to finish instead of being cut off and leaving a spent link.
  const CHECK_MS=15000, CLAIM_MS=120000;
  function mount(document,window,fetcher=(url,options)=>window.fetch(url,options)){
    if(!document?.getElementById||!window)return null;if(mounted.has(document))return mounted.get(document);
    const fragment=window.location?.hash||'';let token=/^#token=[A-Za-z0-9_-]{43}$/.test(fragment)?fragment.slice(7):'';
    let clean=true;try{if(fragment||window.location.search)window.history.replaceState(null,'','/download');}catch{clean=false;token='';}
    const status=document.getElementById('download-status'),button=document.getElementById('download-button'),check=document.getElementById('download-check'),meta=document.getElementById('download-meta');
    if(!status||!button||!check||!meta)return null;
    let csrf='',filename='',phase='checking',destroyed=false,pending=null,controller=null,timer=null,objectUrl=null,revokeTimer=null,attempted=false;
    function message(text,kind=''){status.textContent=text;status.dataset.kind=kind;}
    function update(){button.hidden=phase!=='ready'&&phase!=='claiming';button.disabled=phase!=='ready';button.textContent=phase==='claiming'?'正在领取…':'下载 APK';check.hidden=phase!=='retry';}
    function rejected(code){phase='blocked';meta.hidden=true;message(({DOWNLOAD_USED:'这个链接已经领取过，不能再次下载。',DOWNLOAD_EXPIRED:'下载链接已过期，请在电脑上重新生成。',DOWNLOAD_DEVICE_MISMATCH:'这不是指定的手机浏览器。请在之前配对的浏览器里打开；链接尚未使用。',DEVICE_AUTH_REQUIRED:'请在之前已配对的手机浏览器里打开此链接；链接尚未使用。'})[code]||'这个下载链接不可用，请核对链接。','error');update();}
    async function request(url,data,file=false){
      controller=new (window.AbortController||globalThis.AbortController)();timer=setTimeout(()=>controller?.abort(),file?CLAIM_MS:CHECK_MS);timer?.unref?.();
      try{const result=await fetcher(url,{method:data?'POST':'GET',credentials:'same-origin',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',headers:{Accept:data?'*/*':'application/json',...(data?{'Content-Type':'application/json','X-AImix-Device-CSRF':csrf}:{})},...(data?{body:JSON.stringify(data)}:{}),signal:controller.signal});return{ok:result.ok,status:result.status,body:file&&result.ok?await result.blob():await result.json()};}
      finally{clearTimeout(timer);timer=null;controller=null;}
    }
    async function inspect(){
      if(pending||destroyed||attempted)return pending;
      if(!clean||window.location?.protocol!=='https:'||!TOKEN.test(token)){phase='blocked';message('请扫描完整的专属下载二维码，或打开完整下载链接。','error');update();return false;}
      phase='checking';message('正在确认设备与下载链接…');update();
      pending=(async()=>{try{
        const session=await request('/gateway/download-session');const access=session.body;if(destroyed)return;
        if(!session.ok){if(session.status===401){rejected('DEVICE_AUTH_REQUIRED');return;}throw Error('CHECK_FAILED');}
        if(access?.ok!==true||!TOKEN.test(access.csrfToken||''))throw Error('CHECK_FAILED');csrf=access.csrfToken;
        const response=await request('/gateway/download-info',{token});const details=response.body;if(destroyed)return;
        if(!response.ok){if(response.status>=400&&response.status<500){rejected(details.error?.code);return;}throw Error('CHECK_FAILED');}
        if(details.state==='used'){rejected('DOWNLOAD_USED');return;}
        if(typeof details.filename!=='string'||!/^AImix-\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?\.apk$/.test(details.filename)||!Number.isSafeInteger(details.size)||details.size<1||details.size>50*1024*1024||!Number.isSafeInteger(details.expiresAt))throw Error('CHECK_FAILED');
        filename=details.filename;
        document.getElementById('download-name').textContent=details.filename;document.getElementById('download-size').textContent=(details.size/1024).toFixed(1)+' KB · 仅可领取一次';document.getElementById('download-expiry').textContent='有效至 '+new Date(details.expiresAt).toLocaleString('zh-CN',{hour12:false});meta.hidden=false;
        phase='ready';message('设备确认通过，可以下载。');update();
      }catch{if(!destroyed){phase='retry';message('暂时无法检查连接，下载次数尚未使用。','unknown');update();}}finally{pending=null;}})();return pending;
    }
    async function claim(){
      if(phase!=='ready'||attempted||destroyed)return;attempted=true;phase='claiming';message('正在领取安装包，请保持页面打开。');update();
      try{
        const response=await request('/gateway/download-claim',{token},true);token='';if(destroyed)return;
        if(!response.ok){rejected(response.body?.error?.code);return;}
        const blob=response.body;if(destroyed)return;if(blob.size<1||blob.size>50*1024*1024)throw Error('INVALID_FILE');
        objectUrl=window.URL.createObjectURL(blob);const link=document.createElement('a');link.href=objectUrl;link.download=filename;link.hidden=true;document.body.append(link);link.click();link.remove();
        // The browser copies the file once the download starts; the page then lets go of the package in memory.
        revokeTimer=setTimeout(()=>{revokeTimer=null;if(objectUrl){window.URL.revokeObjectURL(objectUrl);objectUrl=null;}},60000);revokeTimer?.unref?.();
        phase='done';message('下载已发起。本链接已失效，请到浏览器下载列表打开 APK。');update();
      }catch{if(!destroyed){token='';phase='unknown';message('下载结果暂时无法确认，本页不会重复领取。请先查看浏览器下载列表；没有文件时需在电脑上重新生成链接。','unknown');update();}}
    }
    const changedLink=()=>{if(/^#token=[A-Za-z0-9_-]{43}$/.test(window.location.hash||''))window.location.reload?.();};
    button.addEventListener('click',claim);check.addEventListener('click',inspect);const hide=()=>{token='';};window.addEventListener?.('pagehide',hide);window.addEventListener?.('hashchange',changedLink);update();const ready=inspect();
    const api=Object.freeze({ready,destroy(){destroyed=true;token='';clearTimeout(timer);controller?.abort();button.removeEventListener?.('click',claim);check.removeEventListener?.('click',inspect);window.removeEventListener?.('pagehide',hide);window.removeEventListener?.('hashchange',changedLink);clearTimeout(revokeTimer);if(objectUrl){window.URL.revokeObjectURL(objectUrl);objectUrl=null;}mounted.delete(document);}});mounted.set(document,api);return api;
  }
  return Object.freeze({mount});
});
