"use strict";
// Actual file-browser DOM/CSS in an isolated browser; synthetic files, no WebDAV access.
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||"playwright");
const root=path.resolve(__dirname,"..");
const source=fs.readFileSync(path.join(root,"app.js"),"utf8").replace(/\r\n/g,"\n");
const extract=name=>source.match(new RegExp(`^  (?:async )?function ${name}\\([\\s\\S]*?^  }`,"m"))[0];
const action=name=>`[data-action="student-webdav-${name}"]`;
(async()=>{
  const {PDFDocument,rgb}=require("../vendor/pdf-lib.min.js");const doc=await PDFDocument.create();
  for(let i=0;i<2;i++){const page=doc.addPage([595,842]);page.drawRectangle({x:30,y:30,width:535,height:782,color:rgb(i?0.1:0.75,0.25,i?0.75:0.1)});}
  const pdf=Buffer.from(await doc.save());
  const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHANNEL?{channel:process.env.PLAYWRIGHT_CHANNEL}:{})});
  try {
    const page=await browser.newPage({viewport:{width:360,height:640},isMobile:true,hasTouch:true,deviceScaleFactor:3}),errors=[];
    await page.addInitScript(()=>Object.defineProperty(navigator,'pdfViewerEnabled',{get:()=>false}));
    page.on("pageerror",e=>errors.push(e.message));
    await page.route("**/*",async route=>{
      const url=new URL(route.request().url());
      if(['pdf-preview.js','pdfjs-core.js','pdfjs-worker.js'].includes(url.pathname.slice(1)))return route.fulfill({contentType:'text/javascript',body:fs.readFileSync(path.join(root,url.pathname.slice(1)))});
      if(url.pathname==='/test.pdf')return route.fulfill({contentType:'application/pdf',body:pdf});
      if(url.pathname==='/denied.pdf')return route.fulfill({status:403,contentType:'application/json',body:JSON.stringify({error:'Нет доступа к тестовому PDF'})});
      if(url.pathname==='/broken.pdf')return route.fulfill({contentType:'application/pdf',body:'not a PDF'});
      if(url.pathname==='/slow.pdf'){await new Promise(resolve=>setTimeout(resolve,400));return route.fulfill({contentType:'application/pdf',body:pdf}).catch(()=>{});}
      if(url.pathname==='/test.svg')return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="2048" height="3072"><rect width="2048" height="3072" fill="#cde9e3"/><text x="200" y="300" font-size="90">TEST DOCUMENT</text></svg>'});
      return route.fulfill({contentType:'text/html',body:`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><style>${fs.readFileSync(path.join(root,"styles.css"),"utf8")}</style>`});
    });
    await page.goto('http://127.0.0.1/isolated-file-browser');
    await page.addScriptTag({content:`
      const nativeFetch=window.fetch.bind(window),requests=[],downloads=[],renames=[],links=[];
      const recordLockClientId='test-client',deletions=[],deletedLinks=[];
      const applyWebDavFileLinks=(changes,deleting)=>(deleting?deletedLinks:links).push(...changes);
      const isDatabaseDemoMode=()=>Boolean(window.demo);
      const closeTopmostWindowByEscape=()=>{throw Error('Escape reached the underlying window');};
      ${extract('handleGlobalEscapeKey')}
      document.addEventListener('keydown',handleGlobalEscapeKey,true);
      const APP_BASE_URL=new URL('/',location.href);
      const entries=[{name:'Фотография_документа_с_длинным_названием.jpg',path:'image',size:12345,previewKind:'image'},
        {name:'Протокол_итоговой_аттестации_длинное_название.pdf',path:'pdf',size:54321,previewKind:'pdf'},
        {name:'Заявление.docx',path:'text',size:4321,previewKind:'document'},
        {name:'Архив',path:'folder',isDirectory:true},...Array.from({length:30},(_,i)=>({name:'Документ '+i+'.txt',path:'text-'+i,size:100,previewKind:'text'})),
        ...['denied','broken','slow'].map(path=>({name:path+'.pdf',path,size:123,previewKind:'pdf'}))];
      const fetch=async(url,options)=>{
        requests.push({url,body:options?.body,signal:options?.signal});
        if(url==='/list'){const body=JSON.parse(options.body);return {ok:true,json:async()=>({path:body.path,entries:structuredClone(window.deleteEntries||entries)})};}
        if(url==='/api/students/webdav-documents/delete'){
          const body=JSON.parse(options.body);deletions.push({method:options.method,...body});
          if(window.failDelete){window.failDelete=false;return {ok:false,status:409,json:async()=>({error:'Файл изменился на Диске'})};}
          if(window.holdDelete)await new Promise(resolve=>{window.finishDelete=resolve;});
          window.deleteEntries=window.deleteEntries.filter(file=>file.path!==body.path);
          const changes=window.deleteEntries.length?[{collection:'students',id:'s1',field:'enrollmentDocuments',fileId:'file1',from:body.fileName}]:[];
          return {ok:true,json:async()=>({ok:true,links:changes})};
        }
        if(url==='/api/students/webdav-documents/rename'){
          const body=JSON.parse(options.body);renames.push({method:options.method,...body});
          if(body.fileName==='Занято.docx')return {ok:false,json:async()=>({error:'Имя уже используется на диске'})};
          return {ok:true,json:async()=>({ok:true,name:body.fileName,path:'Документы/'+body.fileName,links:[{name:body.fileName}]})};
        }
        if(url==='/preview')return {ok:true,json:async()=>({text:'Тестовый текст документа '.repeat(300),limitedExtraction:true})};
        return nativeFetch(url,options);
      };
      const photoApiUrl=url=>url.endsWith('/list')?'/list':url;
      const getStudentWebDavDocumentFileUrl=(folder,file)=>file==='image'?'/test.svg':['denied','broken','slow'].includes(file)?'/'+file+'.pdf':'/test.pdf';
      const getStudentWebDavDocumentPreviewUrl=()=>'/preview';
      const downloadBlob=(name,blob)=>downloads.push({name,size:blob.size});
      const getStudentWebDavEntryIconKind=()=>'',renderStudentWebDavEntryIcon=()=>'<span class="student-webdav-browser-entry-icon">▧</span>';
      const formatBytes=value=>value+' Б',formatStudentWebDavModifiedAt=()=> '24.09.2026';
      const getStudentWebDavParentPath=value=>value.split('/').slice(0,-1).join('/');
      const clamp=(n,min,max)=>Math.min(max,Math.max(min,n));
      const escapeHtml=value=>String(value??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');const escapeAttr=escapeHtml;
      ${extract('openStudentWebDavDocumentsManager')}
    `});
    async function open(kind,notice=''){
      await page.evaluate(({kind,notice})=>openStudentWebDavDocumentsManager(kind+'/ОченьДлинноеНазваниеПапки/Документы','Тестовая Очень-Длинная Фамилия Имя Отчество',{title:kind==='students'?'Документы слушателя: Тестовая Очень-Длинная Фамилия Имя Отчество':'Документы сотрудника: Тестовая Очень-Длинная Фамилия Имя Отчество',notice}),{kind,notice});
      await page.waitForSelector('[data-student-webdav-list] [data-webdav-browser-entry]');
    }
    async function fits(selector,minHeight=0){
      const box=await page.locator(selector).evaluate(el=>{const r=el.getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,height:r.height,vw:innerWidth,vh:innerHeight};});
      assert.ok(box.left>=-1&&box.top>=-1&&box.right<=box.vw+1&&box.bottom<=box.vh+1&&box.height>=minHeight,selector+': '+JSON.stringify(box));
    }
    for(const kind of ['students','contracts']){
      for(const size of [{width:320,height:568},{width:390,height:844},{width:844,height:390}]){
        await page.setViewportSize(size);await open(kind);
        await fits('.student-webdav-browser-dialog');await fits('[data-student-webdav-list]',150);
        assert.equal(await page.locator('[data-student-webdav-preview]').isVisible(),false);
        await page.click('[data-webdav-browser-entry="image"]');
        await page.waitForFunction(()=>document.querySelector('[data-student-webdav-preview-image]')?.naturalWidth>0);
        await fits('[data-student-webdav-image-stage]',150);await fits('[data-student-webdav-preview-image]');
        await fits(action('preview-expand'));await fits(action('download'));await fits(action('rename'));await fits(action('delete'));
        if(kind==='students'&&size.width===390&&process.env.UI_SCREENSHOT) await page.screenshot({path:process.env.UI_SCREENSHOT});
        assert.match(await page.locator(action('preview-expand')).textContent(),/К файлам/);
        assert.equal(await page.locator('[data-student-webdav-list]').isVisible(),false);
        await page.click(action('preview-zoom-in'));assert.equal(await page.locator('[data-student-webdav-preview-scale]').textContent(),'125%');
        await page.click(action('preview-fit'));await page.click(action('preview-next'));
        await page.waitForFunction(()=>document.querySelector('[data-student-webdav-preview-pdf]')?.dataset.previewReady==='true');
        await fits('[data-student-webdav-pdf-stage]',150);await fits('[data-student-webdav-preview-pdf]');
        assert.equal(await page.locator('[data-student-webdav-preview-pdf]').evaluate(el=>el.tagName),'DIV');
        assert.equal(await page.locator('[data-student-webdav-preview] iframe').count(),0);
        await fits('[data-pdf-scroll]',80);
        assert.equal(await page.locator('[data-pdf-page]').textContent(),'1 / 2');
        assert.ok(await page.locator('[aria-label="Страница 1 из 2"] [data-pdf-canvas]').evaluate(canvas=>{const c=canvas.getContext('2d').getImageData(canvas.width/2,canvas.height/2,1,1).data;return c[3]===255&&c[0]>c[2]*2;}),'Actual coloured PDF pixels, not just a loaded iframe');
        assert.ok(await page.locator('[aria-label="Страница 1 из 2"] [data-pdf-canvas]').evaluate(c=>c.width*c.height<=4000000));
        await page.click('[data-pdf-next]');await page.waitForFunction(()=>document.querySelector('[data-pdf-page]').textContent==='2 / 2');
        assert.ok(await page.locator('[aria-label="Страница 2 из 2"] [data-pdf-canvas]').evaluate(canvas=>{const c=canvas.getContext('2d').getImageData(canvas.width/2,canvas.height/2,1,1).data;return c[2]>c[0]*2;}));
        await page.click(action('preview-rotate-right'));await page.waitForFunction(()=>{const c=document.querySelector('[aria-label="Страница 2 из 2"] [data-pdf-canvas]');return c&&c.width>c.height;});
        await page.click(action('preview-rotate-left'));await page.waitForFunction(()=>{const c=document.querySelector('[aria-label="Страница 2 из 2"] [data-pdf-canvas]');return c&&c.height>c.width;});
        const initialWidth=await page.locator('[aria-label="Страница 2 из 2"] [data-pdf-canvas]').evaluate(c=>parseFloat(c.style.width));
        await page.click(action('preview-zoom-in'));await page.waitForFunction(w=>parseFloat(document.querySelector('[aria-label="Страница 2 из 2"] [data-pdf-canvas]')?.style.width)>w,initialWidth);
        await page.click(action('preview-fit'));await page.waitForFunction(w=>Math.abs(parseFloat(document.querySelector('[aria-label="Страница 2 из 2"] [data-pdf-canvas]')?.style.width)-w)<1,initialWidth);
        if(kind==='students'&&size.width===390&&process.env.PDF_SCREENSHOT)await page.screenshot({path:process.env.PDF_SCREENSHOT});
        await page.click(action('download'));await page.waitForFunction(()=>document.querySelector('[data-student-webdav-status]').textContent.includes('передан'));
        await fits('[data-student-webdav-pdf-stage]',100);
        await page.click(action('preview-next'));await page.waitForSelector('[data-student-webdav-preview-text]');
        await fits('[data-student-webdav-preview-body]',100);
        await page.click(action('preview-expand'));await fits('[data-student-webdav-list]',100);
        await page.click('[data-webdav-browser-entry="folder"]');
        assert.equal(await page.locator('[data-student-webdav-preview]').isVisible(),false);
        await page.click('[data-action="close-student-webdav-browser"]');
      }
    }
    await page.setViewportSize({width:1366,height:900});await open('students');
    assert.equal(await page.locator('[data-student-webdav-preview]').isVisible(),true);
    await page.click('[data-webdav-browser-entry="image"]');await fits('[data-student-webdav-list]',200);await fits('[data-student-webdav-preview]',200);
    await page.setViewportSize({width:390,height:700});await page.waitForFunction(()=>document.querySelector('.student-webdav-browser-workspace').classList.contains('is-preview-expanded'));
    await fits('[data-student-webdav-image-stage]',200);
    await page.setViewportSize({width:844,height:390});await fits('[data-student-webdav-image-stage]',150);
    await page.setViewportSize({width:1366,height:900});await page.waitForFunction(()=>!document.querySelector('.student-webdav-browser-workspace').classList.contains('is-preview-expanded'));
    await fits('[data-student-webdav-list]',200);
    await page.setViewportSize({width:360,height:640});await open('contracts','Локальная папка недоступна. Используется WebDAV. '.repeat(12));
    await fits('[data-student-webdav-list]',150);await page.click('[data-webdav-browser-entry="image"]');await fits('[data-student-webdav-image-stage]',100);
    await page.click('[data-action="close-student-webdav-browser"]');await page.setViewportSize({width:390,height:844});
    await open('students');
    await page.click('[data-webdav-browser-entry="denied"]');await page.waitForSelector('.student-webdav-browser-pdf-stage.is-load-error');
    assert.match(await page.locator('[data-student-webdav-media-loading]').textContent(),/Нет доступа/);
    await page.click(action('preview-expand'));await page.click('[data-webdav-browser-entry="broken"]');
    await page.waitForSelector('.student-webdav-browser-pdf-stage.is-load-error');
    assert.notEqual(await page.locator('[data-student-webdav-preview-pdf]').getAttribute('data-preview-ready'),'true');
    await page.click(action('preview-expand'));await page.click('[data-webdav-browser-entry="slow"]');
    await page.click(action('preview-expand'));await page.click('[data-webdav-browser-entry="image"]');
    assert.equal(await page.evaluate(()=>requests.filter(r=>r.url==='/slow.pdf').every(r=>r.signal.aborted)),true);
    await page.waitForFunction(()=>document.querySelector('[data-student-webdav-preview-image]')?.naturalWidth>0);
    await page.click(action('preview-expand'));await page.click('[data-webdav-browser-entry="slow"]');
    await page.click('[data-action="close-student-webdav-browser"]');
    assert.equal(await page.evaluate(()=>requests.filter(r=>r.url==='/slow.pdf').every(r=>r.signal.aborted)),true);
    const editor='dialog[data-webdav-rename]',input=page.locator(editor+' input'),error=page.locator(editor+' [role="alert"]');
    for (const width of [320,390,844,1366]) {
      await page.setViewportSize({width,height:width===320?568:width===844?390:850});
      await open('students');
      await page.click('[data-webdav-browser-entry="text"]');
      await fits(action('rename'));
      await page.click(action('rename'));
      await fits(editor);await fits(editor+' [type="submit"]');
      assert.equal(await input.inputValue(),'Заявление');
      assert.equal(await page.locator(editor+' .student-webdav-rename-name span').textContent(),'.docx');
      await input.press('Escape');
      await page.waitForSelector(editor,{state:'detached'});
      assert.equal(await page.locator('[data-student-webdav-preview]').isVisible(),true);
      await page.locator(action('rename')).press('F2');
      const start=await page.evaluate(()=>renames.length);
      for (const invalid of [' ', '../вне папки', 'Файл?']) {
        await input.fill(invalid);await input.press('Enter');await error.waitFor();
      }
      assert.equal(await page.evaluate(()=>renames.length),start);
      await input.fill('Занято');await input.press('Enter');await error.waitFor();
      assert.match(await error.textContent(),/уже используется/);
      assert.equal(await page.locator('.student-webdav-browser-preview-title strong').textContent(),'Заявление.docx');
      await input.fill('Новое имя');await page.click(editor+' [type="submit"]');
      await page.waitForSelector(editor,{state:'detached'});
      assert.deepEqual(await page.evaluate(()=>renames.at(-1)),{method:'POST',folder:'students/ОченьДлинноеНазваниеПапки',path:'text',fileName:'Новое имя.docx',clientId:'test-client'});
      assert.equal(await page.evaluate(()=>links.at(-1).name),'Новое имя.docx');
      const title=page.locator('.student-webdav-browser-preview-title strong');
      assert.equal(await title.textContent(),'Новое имя.docx');
      assert.equal(await page.locator('.student-webdav-browser-entry.is-selected').getAttribute('data-webdav-browser-entry'),'Документы/Новое имя.docx');
      await page.click(action('download'));
      await page.waitForFunction(()=>document.querySelector('[data-student-webdav-status]').textContent.includes('передан'));
      assert.equal(await page.evaluate(()=>downloads.at(-1).name),'Новое имя.docx');
      await page.click(action('preview-next'));assert.notEqual(await title.textContent(),'Новое имя.docx');
      await page.click(action('preview-previous'));assert.equal(await title.textContent(),'Новое имя.docx');
      await page.click('[data-action="close-student-webdav-browser"]');
    }
    const confirmation='dialog[data-webdav-delete]',submit=confirmation+' [type="submit"]',cancel=confirmation+' [data-delete-cancel][autofocus]';
    const first='Заявление_слушателя_с_длинным_названием_для_проверки_подтверждения.docx',second='Соседний файл.txt';
    const deleteFiles=[first,second].map((name,index)=>({
      name,path:'Документы/'+name,size:4321+index,modifiedAt:'2026-12-30T12:34:56Z',etag:'"v1"',previewKind:index?'text':'document'
    }));
    const title=page.locator('.student-webdav-browser-preview-title strong');
    const closeConfirmation=()=>page.waitForSelector(confirmation,{state:'detached'});
    for(const [width,kind] of [[320,'students'],[1366,'contracts']]){
      await page.setViewportSize({width,height:width===320?568:900});
      await page.evaluate(files=>{window.deleteEntries=files;window.failDelete=true;window.holdDelete=false;deletions.length=0;deletedLinks.length=0;},deleteFiles);
      await open(kind);
      assert.equal(await page.locator(action('delete')).count(),0);
      await page.locator('[data-webdav-browser-entry]').first().click();
      await fits(action('delete'));
      const expected=file=>({method:'POST',folder:kind+'/ОченьДлинноеНазваниеПапки',path:file.path,fileName:file.name,
        clientId:'test-client',confirmed:true,size:file.size,modifiedAt:file.modifiedAt,etag:file.etag});
      for(const escape of [false,true]){
        await page.click(action('delete'));
        await fits(confirmation);await fits(cancel);await fits(submit);
        const warning=await page.locator(confirmation).textContent();
        assert.ok(warning.includes(first));assert.match(warning,/навсегда/iu);
        assert.equal(await page.locator(cancel).evaluate(button=>button===document.activeElement),true);
        if(escape)await page.keyboard.press('Escape');else await page.click(cancel);
        await closeConfirmation();
        assert.equal(await page.evaluate(()=>deletions.length),0);
        assert.equal(await title.textContent(),first);
        assert.equal(await page.locator('[data-webdav-browser-entry]').count(),2);
      }
      await page.click(action('delete'));await page.click(submit);
      const failure=page.locator(confirmation+' [role="alert"]');
      await failure.waitFor();assert.match(await failure.textContent(),/Файл изменился/);
      assert.equal(await page.locator(submit).isEnabled(),true);
      assert.equal(await page.locator('[data-webdav-browser-entry]').count(),2);
      assert.equal(await title.textContent(),first);
      assert.deepEqual(await page.evaluate(()=>deletions),[expected(deleteFiles[0])]);
      assert.equal(await page.evaluate(()=>deletedLinks.length),0);
      await page.evaluate(()=>{window.holdDelete=true;});
      await page.click(submit);
      await page.waitForFunction(()=>typeof window.finishDelete==='function');
      assert.equal(await page.locator(submit).isDisabled(),true);
      await page.keyboard.press('Escape');
      assert.equal(await page.locator(confirmation).isVisible(),true);
      await page.evaluate(()=>{window.holdDelete=false;window.finishDelete();delete window.finishDelete;});
      await closeConfirmation();
      assert.equal(await page.locator('[data-webdav-browser-entry]').count(),1);
      assert.equal(await page.locator('.student-webdav-browser-entry.is-selected').getAttribute('data-webdav-browser-entry'),deleteFiles[1].path);
      assert.equal(await title.textContent(),second);
      assert.deepEqual(await page.evaluate(()=>deletedLinks.map(change=>change.from)),[first]);
      await page.click(action('delete'));
      assert.ok((await page.locator(confirmation).textContent()).includes(second));
      await page.click(submit);await closeConfirmation();
      await page.waitForSelector('[data-student-webdav-list] .student-webdav-browser-empty');
      assert.equal(await page.locator('[data-webdav-browser-entry]').count(),0);
      assert.equal(await page.locator(action('delete')).count(),0);
      assert.equal(await title.count(),0);
      assert.deepEqual(await page.evaluate(()=>deletions),[expected(deleteFiles[0]),expected(deleteFiles[0]),expected(deleteFiles[1])]);
      await page.click('[data-action="close-student-webdav-browser"]');
    }
    await page.evaluate(()=>{delete window.deleteEntries;window.demo=true;});await open('contracts');await page.click('[data-webdav-browser-entry="text"]');
    assert.equal(await page.locator(action('rename')).count(),0);
    assert.equal(await page.locator(action('delete')).count(),0);
    assert.deepEqual(errors,[]);
    console.log('PASS: WebDAV delete confirmation, cancel/Escape, conflict/retry, pending request, linked files, next/last file, demo mode at 320px and desktop');
    console.log('PASS: both card browsers at 320/390/844px, real PDF canvas without native viewer, page navigation/zoom/rotation, 4MP limit, 403/corrupt PDF, abort on switching/closing, image/text/downloads, long warnings and desktop split view');
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
