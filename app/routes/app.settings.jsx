import { useFetcher, useLoaderData, useNavigate, useNavigation } from "react-router";
import LoadingSkeleton from "../components/LoadingSkeleton/LoadingSkeleton";


import { authenticate } from "../shopify.server";
import db from "../db.server";
import { useEffect, useState } from "react";
import { useAppBridge } from "../lib/appBridge";
import { getRemainingTrialDays } from "../utilis/remainTrialDaysCount";
import JudgemeEmailCard from "../components/JudgemeEmailCard/JudgemeEmailCard";
import { isOfferedTo, judgemeConfig } from "../lib/judgeme/api.server";
import { disconnect, judgemeView, startConnect } from "../lib/judgeme/connection.server";
import { supportModeOf } from "../lib/support/access.server";
export const loader = async ({ request }) => {
    const auth = await authenticate.admin(request);
    const { session, redirect } = auth;

    const shop = await db.shop.findUnique({
        where: {
            shopifyDomain: session.shop
        },
        select: {
            id: true,
            shopifyDomain: true,
            appDisabled: true,
            createdAt: true,
            trialDays: true,
            plan: true
        }
    });

    if (!shop?.plan) {
        throw redirect('/app/plans');
    }

    if (shop?.plan?.isTestPlan) {
        const remaingTrialDays = getRemainingTrialDays(shop?.createdAt, shop?.trialDays);

        if (!shop?.plan || (shop?.plan?.isTestPlan && remaingTrialDays < 1)) {
            throw redirect('/app/plans');
        }
    }



    return {
        shopData: shop,
        judgemeEmail: await judgemeView(shop),
        isSupportAgent: Boolean(supportModeOf(auth)),
    };
}

const Settings = () => {
    const { shopData, judgemeEmail, isSupportAgent } = useLoaderData();
    const shopify = useAppBridge();
    const navigation = useNavigation();
    const navigate = useNavigate();
    const fetcher = useFetcher();
    const [disableApp, setDisableApp] = useState(
        shopData?.appDisabled ? "yes" : "no"
    );

    //console.log('totalproduct', totalproduct);

    //console.log('PD:', totalPd, 'PB:', totalPublishProduct);

    useEffect(() => {
        if (fetcher?.data?.success) {
            shopify.toast.show('App Status updted Successfully', { duration: 2000 });
        }

    }, [fetcher]);

    const handlechangeAppDisabled = (data) => {
        setDisableApp(data)
        const formData = { appDisabled: data === 'yes' ? true : false };
        fetcher.submit(formData, { method: 'post' });
    }


    return (navigation.state === "loading" ? <LoadingSkeleton /> :

        <s-page
            inlineSize="small"
        >
            <s-query-container>
                <s-stack
                    padding="large-100 none large none"
                    direction="inline"
                    gap="small"
                    justifyContent="start"
                    alignItems="center"
                >
                    <s-button onClick={() => navigate("/app")} accessibilityLabel="Back to affiliate" icon="arrow-left" variant="tertiary"></s-button>
                    <s-heading>Settings</s-heading>
                </s-stack>
                <s-stack padding="large-100 none large none" gap="base">
                    <s-section>
                        <s-choice-list
                            label="Disable App"
                            name="appDisable"
                            details="Warning: Disabling the app will stop all components from working and remove them from all embedded locations."
                            onChange={(e) => handlechangeAppDisabled(e.target.values[0])}
                        >

                            <s-choice defaultSelected={disableApp === "no"} value="no">No</s-choice>
                            <s-choice defaultSelected={disableApp === "yes"} value="yes">Yes</s-choice>
                        </s-choice-list>
                    </s-section>
                    {judgemeEmail && <JudgemeEmailCard view={judgemeEmail} isSupportAgent={isSupportAgent} />}
                </s-stack>
            </s-query-container>
        </s-page>
    )
}

export default Settings


/** Connect or disconnect Judge.me Email. Connecting returns the address of its approval page. */
async function judgemeEmailAction(intent, shopifyDomain) {
    try {
        const config = judgemeConfig();
        const shop = await db.shop.findUnique({ where: { shopifyDomain }, select: { id: true } });
        if (!config || !shop) return { intent, success: false };
        if (intent === 'judgeme-disconnect') return { intent, success: await disconnect(shop.id) };
        if (!isOfferedTo(config, shopifyDomain)) return { intent, success: false };
        return { intent, success: true, authorizeUrl: await startConnect(config, shop.id) };
    } catch (error) {
        console.error('[judgeme-email]', intent, 'failed:', shopifyDomain, error?.message);
        return { intent, success: false };
    }
}

export const action = async ({ request }) => {
    // Sign in before reading the form: support mode logs what was submitted.
    const auth = await authenticate.admin(request);
    const { session } = auth;
    const formData = await request.formData();

    const intent = formData.get('intent');
    if (intent === 'judgeme-connect' || intent === 'judgeme-disconnect') {
        // It decides whether the store's customers are emailed, so only the merchant may change it.
        if (supportModeOf(auth)) return { intent, success: false };
        return judgemeEmailAction(intent, session.shop);
    }

    const appDisabled = formData.get('appDisabled') === 'true' ? true : false;

    const shopData = await db.shop.update({
        where: {
            shopifyDomain: session.shop
        },
        data: {
            appDisabled
        }
    });

    if (shopData?.id) {
        return {
            success: true,
        }
    }
    return {
        success: false,
    }
}