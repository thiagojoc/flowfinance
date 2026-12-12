import asyncio
from playwright.async_api import async_playwright
B='http://localhost:8765/app/?demo=1&limpo=1'
async def main():
    async with async_playwright() as p:
        b=await p.chromium.launch(); pg=await b.new_page(viewport={'width':390,'height':844},device_scale_factor=2)
        errs=[]; pg.on('pageerror',lambda e:errs.append(str(e)[:100]))
        await pg.goto(B); await pg.wait_for_timeout(6500)
        async def shot(n):
            await pg.wait_for_timeout(900); await pg.screenshot(path=f'/tmp/cap_{n}.png')
        await shot('inicio')
        await pg.evaluate("state.view='launch';render();window.scrollTo(0,0)"); await pg.wait_for_timeout(400)
        print(await pg.evaluate("[...document.querySelectorAll('input,select')].filter(e=>e.offsetParent).map(e=>e.tagName+'#'+e.id+':'+(e.placeholder||'')).join(' | ')"))
        await pg.evaluate("(()=>{const i=[...document.querySelectorAll('input')].filter(e=>e.offsetParent)[0]; if(i){i.focus();}})()"); await pg.keyboard.type('18640'); await pg.evaluate("document.activeElement.blur(); [...document.querySelectorAll('select')].filter(e=>e.offsetParent).forEach(s=>{ if(s.options.length>2){s.selectedIndex=2; s.dispatchEvent(new Event('change',{bubbles:true}))} })"); await shot('lancar')
        await pg.evaluate("state.view='planning';state.financa='parcelas';render();window.scrollTo(0,0)"); await pg.wait_for_timeout(500)
        await pg.evaluate("(()=>{const e=[...document.querySelectorAll('.section-title')].find(x=>x.textContent.includes('PARCELAS'));void e})()"); await shot('parcelas')
        await pg.evaluate("state.view='charts';render()"); await pg.wait_for_timeout(1200)
        await pg.evaluate("(()=>{const e=[...document.querySelectorAll('.section-title')].find(x=>x.textContent.includes('AUDITORIA'));e&&window.scrollTo(0,e.getBoundingClientRect().top+scrollY-90)})()"); await shot('auditoria')
        await pg.evaluate("state.view='dashboard';render();window.scrollTo(0,0);mostrarMesQuitado()"); await shot('quitado')
        print('erros',errs); await b.close()
asyncio.run(main())
