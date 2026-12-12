import subprocess, math
from PIL import Image, ImageDraw, ImageFont, ImageFilter, ImageEnhance
W,H,FPS=1080,1920,30
F=lambda s: ImageFont.truetype('BricolageGrotesque-Bold.ttf', s)
cache={}
def img(n):
    if n not in cache: cache[n]=Image.open(f'cap/{n}.png').convert('RGB')
    return cache[n]
def ease(x): return 1-(1-x)**3
def view(name, rect0, rect1, t):
    """rect=(cx,cy,w) em pixels da captura 780x1688; altura = w*16/9"""
    e=ease(min(1,max(0,t)))
    cx=rect0[0]+(rect1[0]-rect0[0])*e; cy=rect0[1]+(rect1[1]-rect0[1])*e; w=rect0[2]+(rect1[2]-rect0[2])*e
    h=w*16/9; im=img(name)
    x0=cx-w/2; y0=cy-h/2
    x0=max(0,min(im.width-w,x0)); y0=max(0,min(im.height-h,y0)) if h<=im.height else (im.height-h)/2
    box=(int(x0),int(y0),int(x0+w),int(y0+h))
    if h>im.height:
        canvas=Image.new('RGB',(int(w),int(h)),(11,18,32)); canvas.paste(im.crop((int(x0),0,int(x0+w),im.height)),(0,int((h-im.height)/2))); return canvas.resize((W,H),Image.LANCZOS)
    return im.crop(box).resize((W,H),Image.LANCZOS)
def wrap(d,text,font,maxw):
    words=text.split(' '); lines=[]; cur=''
    for w_ in words:
        t=(cur+' '+w_).strip()
        if d.textlength(t,font=font)<=maxw: cur=t
        else: lines.append(cur); cur=w_
    lines.append(cur); return lines
def caption(fr, text, t, y=330, size=92, color=(255,255,255), hl=None, band=True):
    pop=min(1,t/0.18); s=0.82+0.18*ease(pop)
    font=F(int(size*s)); d=ImageDraw.Draw(fr)
    if band:
        ls=wrap(d,text,font,W-140); lh_=int(size*s*1.08); hh=len(ls)*lh_
        mw=max(d.textlength(l,font=font) for l in ls)
        ov=Image.new('RGBA',fr.size,(0,0,0,0)); od=ImageDraw.Draw(ov)
        od.rounded_rectangle(((W-mw)/2-40,y-hh/2-26,(W+mw)/2+40,y+hh/2+30),radius=36,fill=(5,10,20,205))
        fr.paste(Image.alpha_composite(fr.convert('RGBA'),ov).convert('RGB'))
    lines=wrap(d,text,font,W-140)
    lh=int(size*s*1.08)
    for i,l in enumerate(lines):
        tw=d.textlength(l,font=font); x=(W-tw)/2; yy=y+i*lh-(len(lines)*lh)/2
        c=hl if (hl and i==len(lines)-1) else color
        d.text((x,yy),l,font=font,fill=c,stroke_width=10,stroke_fill=(0,0,0))
def dim(fr,k): return ImageEnhance.Brightness(fr).enhance(k)
FULL=(390,844,780)  # tela inteira
typing=[f't{i:02d}' for i in range(0,25)]
scenes=[]
def S(dur,fn): scenes.append((dur,fn))
# A gancho
def A(t):
    fr=dim(view('dash',FULL,(390,760,700),t/1.2),0.3)
    caption(fr,'Seu 13º caiu?',t,y=820,size=150,hl=(74,222,128),band=False); caption(fr,'Faz isso antes de gastar',max(0,t-0.35),y=1130,size=70); return fr
S(1.3,A)
def B(t):
    k=min(len(typing)-1,int(t/1.5*len(typing)))
    fr=view(typing[k],(390,300,780),(390,280,720),t/1.7)
    caption(fr,'Joga no app:',t,y=1450,size=96); return fr
S(1.7,B)
def C(t):
    fr=view('res',(390,500,780),(390,420,600),t/1.1)
    caption(fr,'Lançou em 2 segundos',t,y=1480,size=86,hl=(74,222,128)); return fr
S(1.1,C)
def box(fr,r,c,t):
    if t<0.65: return
    a=min(1,(t-0.65)/0.15); d=ImageDraw.Draw(fr); g=int(8*a)+2
    d.rounded_rectangle(r,radius=30,outline=c,width=g)
def D(t):
    fr=view('dash2',(390,900,780),(330,1350,580),t/0.6); box(fr,(60,1170,740,1420),(248,113,113),t)
    caption(fr,'Agora olha o que ainda vai sair',t,y=360,size=92,hl=(248,113,113)); return fr
S(2.0,D)
def E(t):
    k=min(4,int(t/0.42)); fr=view(f'p{k}',FULL,FULL,1)
    caption(fr,'Fatura, escola, luz, internet...',t if k==0 else 1,y=260,size=78); return fr
S(2.1,E)
def G(t):
    fr=view('dash2',(390,900,780),(560,1360,380),t/0.6); box(fr,(290,790,990,1150),(74,222,128),t)
    caption(fr,'ISSO é o que sobra de verdade',t,y=360,size=100,hl=(74,222,128)); return fr
S(1.9,G)
def Z(t):
    fr=Image.new('RGB',(W,H),(11,18,32)); lg=Image.open('icon-192.png').convert('RGBA').resize((220,220))
    fr.paste(lg,((W-220)//2,430),lg)
    d=ImageDraw.Draw(fr); f=F(84); tw=d.textlength('FlowCents',font=f); d.text(((W-tw)/2,680),'FlowCents',font=f,fill=(255,255,255))
    caption(fr,'Manda pra quem já gastou o 13º na cabeça',t,y=1080,size=92,hl=(74,222,128),band=False)
    f2=F(46); s='flowcents.com.br'; tw=d.textlength(s,font=f2); d.text(((W-tw)/2,1500),s,font=f2,fill=(160,170,190))
    return fr
S(2.6,Z)
total=sum(d for d,_ in scenes); print('total',total)
p=subprocess.Popen(['ffmpeg','-v','error','-y','-f','rawvideo','-pix_fmt','rgb24','-s',f'{W}x{H}','-r',str(FPS),'-i','-','-c:v','libx264','-preset','veryfast','-crf','19','-pix_fmt','yuv420p','v.mp4'],stdin=subprocess.PIPE)
cuts=[]; t0=0
for dur,fn in scenes:
    cuts.append(t0); n=int(round(dur*FPS))
    for i in range(n): p.stdin.write(fn(i/FPS).tobytes())
    t0+=dur
p.stdin.close(); p.wait()
open('cuts.txt','w').write(' '.join(f'{c:.2f}' for c in cuts)+f' {total:.2f}')
