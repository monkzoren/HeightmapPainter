// Heightmap Painter live link. Written against Unreal Engine 5.2.
//
// Requests are handled on the game thread (the HTTP server ticks there), so they can touch the
// editor world directly. All requests must come from this machine, without a browser Origin and
// with a loopback Host header, so web pages open in a browser cannot reach the editor.

#include "HeightmapPainterLinkModule.h"
#include "HeightmapPainterLinkSettings.h"

#include "Runtime/Launch/Resources/Version.h"
#include "Modules/ModuleManager.h"
#include "Misc/App.h"
#include "Misc/EngineVersion.h"
#include "Misc/Crc.h"
#include "Misc/PackageName.h"
#include "HAL/PlatformTime.h"
#include "UObject/UObjectGlobals.h"
#include "UObject/Package.h"
#include "EngineUtils.h"
#include "GameFramework/Actor.h"
#include "Components/PrimitiveComponent.h"
#include "Editor.h"
#include "ScopedTransaction.h"
#include "Engine/Texture2D.h"
#include "AssetRegistry/AssetRegistryModule.h"
#include "Framework/Notifications/NotificationManager.h"
#include "Widgets/Notifications/SNotificationList.h"

#include "Landscape.h"
#include "LandscapeProxy.h"
#include "LandscapeInfo.h"
#include "LandscapeInfoMap.h"
#include "LandscapeComponent.h"
#include "Engine/World.h"
#include "Engine/Level.h"
#include "Engine/WorldComposition.h"
#include "Engine/LevelStreaming.h"
#include "Engine/LevelStreamingDynamic.h"
#include "EditorLevelUtils.h"
#include "LandscapeEdit.h"
#include "LandscapeLayerInfoObject.h"

#include "HttpServerModule.h"
#include "IHttpRouter.h"
#include "HttpPath.h"
#include "HttpServerRequest.h"
#include "HttpServerResponse.h"
#include "HttpResultCallback.h"
#include "IPAddress.h"

#include "Dom/JsonObject.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonWriter.h"
#include "Serialization/JsonSerializer.h"
#include "Policies/CondensedJsonPrintPolicy.h"

#define LOCTEXT_NAMESPACE "HeightmapPainterLink"

DEFINE_LOG_CATEGORY_STATIC(LogHeightmapPainterLink, Log, All);

// 5.4 turned the route handler from a TFunction into a delegate.
// Variadic: a lambda's capture list has commas, which would split a one-argument macro.
#if ENGINE_MAJOR_VERSION > 5 || (ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 4)
#define HP_HANDLER(...) FHttpRequestHandler::CreateLambda(__VA_ARGS__)
#else
#define HP_HANDLER(...) FHttpRequestHandler(__VA_ARGS__)
#endif

namespace HeightmapPainterLink
{
	static constexpr int32 Protocol = 5; // 5: World Composition tiles, landscapes without an ALandscape, rectangles
	// 4: GET /hp/volumes
	// 2: GET /hp/layer. 3: POST /hp/heights/set, heights are read without the app's edit layer.
	/** The edit layer the app keeps its heights in. The app writes it and never reads it back. */
	static const FName AppLayerName(TEXT("Heightmap Painter"));
	static constexpr int64 MaxBlobBytes = 1024ll * 1024 * 1024;
	static constexpr int32 MaxBlobs = 32;

	static TUniquePtr<FHttpServerResponse> Bytes(TArray<uint8>&& Body, const FString& Type, EHttpServerResponseCodes Code = EHttpServerResponseCodes::Ok)
	{
		TUniquePtr<FHttpServerResponse> Response = FHttpServerResponse::Create(MoveTemp(Body), Type);
		Response->Code = Code;
		return Response;
	}

	static TUniquePtr<FHttpServerResponse> Text(const FString& Message, EHttpServerResponseCodes Code)
	{
		FTCHARToUTF8 Utf8(*Message);
		TArray<uint8> Body(reinterpret_cast<const uint8*>(Utf8.Get()), Utf8.Length());
		return Bytes(MoveTemp(Body), TEXT("text/plain; charset=utf-8"), Code);
	}

	static TUniquePtr<FHttpServerResponse> Json(const TSharedRef<FJsonObject>& Object)
	{
		FString Out;
		const TSharedRef<TJsonWriter<TCHAR, TCondensedJsonPrintPolicy<TCHAR>>> Writer = TJsonWriterFactory<TCHAR, TCondensedJsonPrintPolicy<TCHAR>>::Create(&Out);
		FJsonSerializer::Serialize(Object, Writer);
		FTCHARToUTF8 Utf8(*Out);
		TArray<uint8> Body(reinterpret_cast<const uint8*>(Utf8.Get()), Utf8.Length());
		return Bytes(MoveTemp(Body), TEXT("application/json"));
	}

	static TSharedPtr<FJsonObject> ParseBody(const FHttpServerRequest& Request)
	{
		FUTF8ToTCHAR Conv(reinterpret_cast<const ANSICHAR*>(Request.Body.GetData()), Request.Body.Num());
		const FString Str(Conv.Length(), Conv.Get());
		TSharedPtr<FJsonObject> Object;
		const TSharedRef<TJsonReader<>> Reader = TJsonReaderFactory<>::Create(Str);
		if (!FJsonSerializer::Deserialize(Reader, Object))
		{
			return nullptr;
		}
		return Object;
	}

	static const FString* Query(const FHttpServerRequest& Request, const TCHAR* Key)
	{
		return Request.QueryParams.Find(Key);
	}

	static bool QueryInt(const FHttpServerRequest& Request, const TCHAR* Key, int64& Out)
	{
		const FString* Value = Query(Request, Key);
		if (!Value || Value->IsEmpty() || !Value->IsNumeric())
		{
			return false;
		}
		Out = FCString::Atoi64(**Value);
		return true;
	}

	static bool ValidBlobId(const FString& Id)
	{
		if (Id.IsEmpty() || Id.Len() > 32)
		{
			return false;
		}
		for (const TCHAR C : Id)
		{
			if (!FChar::IsAlnum(C))
			{
				return false;
			}
		}
		return true;
	}

	static void Notify(const FText& Message, bool bError = false)
	{
		FNotificationInfo Info(Message);
		Info.ExpireDuration = bError ? 6.f : 3.f;
		Info.bUseSuccessFailIcons = true;
		TSharedPtr<SNotificationItem> Item = FSlateNotificationManager::Get().AddNotification(Info);
		if (Item.IsValid())
		{
			Item->SetCompletionState(bError ? SNotificationItem::CS_Fail : SNotificationItem::CS_Success);
		}
	}

	using FTarget = FHeightmapPainterLinkModule::FTarget;

	static UWorld* EditorWorld()
	{
		return GEditor ? GEditor->GetEditorWorldContext().World() : nullptr;
	}

	static FString GuidId(const FGuid& Guid)
	{
		return Guid.ToString(EGuidFormats::Digits);
	}

	/** Paint layers that can take weights (not the visibility layer). */
	static void PaintLayers(ULandscapeInfo* Info, TArray<FName>& OutNames, TArray<ULandscapeLayerInfoObject*>& OutInfos)
	{
		for (const FLandscapeInfoLayerSettings& Layer : Info->Layers)
		{
			if (Layer.LayerInfoObj && Layer.LayerInfoObj == ALandscapeProxy::VisibilityLayer)
			{
				continue;
			}
			OutNames.Add(Layer.GetLayerName());
			OutInfos.Add(Layer.LayerInfoObj);
		}
	}

	/** True if the landscape has edit layers. Needs its ALandscape: streaming proxies alone have none. */
	static bool HasEditLayers(const FTarget& T)
	{
		return T.Actor && T.Actor->HasLayersContent();
	}

	/**
	 * Reads heights from the final (merged) heightmap, whatever edit layer is selected in Landscape mode.
	 * Where no component is loaded (a tile that is not loaded) `Out` is left as it is.
	 */
	static void ReadHeights(const FTarget& T, int32 X1, int32 Y1, int32 X2, int32 Y2, uint16* Out)
	{
		TUniquePtr<FScopedSetLandscapeEditingLayer> Scope;
		if (HasEditLayers(T))
		{
			Scope = MakeUnique<FScopedSetLandscapeEditingLayer>(T.Actor, FGuid());
		}
		FLandscapeEditDataInterface Edit(T.Info);
		Edit.GetHeightDataFast(X1, Y1, X2, Y2, Out, 0);
	}

	/**
	 * An actor's bounding box in its own space (before its location, rotation and scale), from all
	 * its registered primitive components, colliding or not. Worked out here because
	 * AActor::CalcComponentsBoundingBoxInLocalSpace is not in every 5.2 engine build.
	 */
	static FBox LocalBounds(const AActor* Actor)
	{
		FBox Box(ForceInit);
		const FTransform ActorToWorld = Actor->GetActorTransform();
		TInlineComponentArray<UPrimitiveComponent*> Components;
		Actor->GetComponents(Components);
		for (const UPrimitiveComponent* Component : Components)
		{
			if (Component && Component->IsRegistered())
			{
				const FTransform ComponentToActor = Component->GetComponentTransform().GetRelativeTransform(ActorToWorld);
				Box += Component->CalcBounds(ComponentToActor).GetBox();
			}
		}
		return Box;
	}

	/** The app's own edit layer, if the landscape has one. */
	static const FLandscapeLayer* AppLayer(const FTarget& T)
	{
		if (!HasEditLayers(T))
		{
			return nullptr;
		}
		const int32 Index = T.Actor->GetLayerIndex(AppLayerName);
		return Index == INDEX_NONE ? nullptr : T.Actor->GetLayer(Index);
	}

	/**
	 * Heights as Unreal has them without the app's edit layer: the merged heights minus what that
	 * layer adds. This is what the app pulls and what the revision follows, so what the app sends
	 * never comes back to it as an edit made in Unreal.
	 */
	static void ReadBaseHeights(const FTarget& T, int32 X1, int32 Y1, int32 X2, int32 Y2, uint16* Out)
	{
		ReadHeights(T, X1, Y1, X2, Y2, Out);
		const FLandscapeLayer* Layer = AppLayer(T);
		if (!Layer || !Layer->bVisible)
		{
			return;
		}
		const int32 Num = (X2 - X1 + 1) * (Y2 - Y1 + 1);
		TArray<uint16> Own;
		Own.Init(32768, Num); // no offset where nothing is loaded
		{
			FScopedSetLandscapeEditingLayer Scope(T.Actor, Layer->Guid);
			FLandscapeEditDataInterface Edit(T.Info);
			Edit.GetHeightDataFast(X1, Y1, X2, Y2, Own.GetData(), 0);
		}
		const float Alpha = Layer->HeightmapAlpha;
		for (int32 i = 0; i < Num; i++)
		{
			// an edit layer stores an offset around the 16-bit midpoint
			const int32 Delta = FMath::RoundToInt((int32(Own[i]) - 32768) * Alpha);
			Out[i] = uint16(FMath::Clamp(int32(Out[i]) - Delta, 0, 65535));
		}
	}

	/** Reads one paint layer's final (merged) weights, 0..255. */
	static void ReadWeights(const FTarget& T, ULandscapeLayerInfoObject* Layer, int32 X1, int32 Y1, int32 X2, int32 Y2, uint8* Out)
	{
		TUniquePtr<FScopedSetLandscapeEditingLayer> Scope;
		if (HasEditLayers(T))
		{
			Scope = MakeUnique<FScopedSetLandscapeEditingLayer>(T.Actor, FGuid());
		}
		FLandscapeEditDataInterface Edit(T.Info);
		Edit.GetWeightDataFast(Layer, X1, Y1, X2, Y2, Out, 0);
	}

	/**
	 * The rectangle a GET is about, in landscape coordinates (inclusive). With x0 and x1, all four
	 * are landscape coordinates and the ends are exclusive. Without them (apps before protocol 5),
	 * y0 and y1 are rows of the whole landscape.
	 */
	static bool QueryRect(const FHttpServerRequest& Request, const FTarget& T, FIntRect& Out)
	{
		int64 X0 = 0, X1 = 0, Y0 = 0, Y1 = 0;
		if (!QueryInt(Request, TEXT("y0"), Y0) || !QueryInt(Request, TEXT("y1"), Y1))
		{
			return false;
		}
		if (!QueryInt(Request, TEXT("x0"), X0) || !QueryInt(Request, TEXT("x1"), X1))
		{
			X0 = T.MinX;
			X1 = int64(T.MaxX) + 1;
			Y0 += T.MinY;
			Y1 += T.MinY;
		}
		if (X0 < T.MinX || Y0 < T.MinY || X1 > int64(T.MaxX) + 1 || Y1 > int64(T.MaxY) + 1 || X1 <= X0 || Y1 <= Y0)
		{
			return false;
		}
		Out = FIntRect(int32(X0), int32(Y0), int32(X1) - 1, int32(Y1) - 1);
		return true;
	}

	/**
	 * The rectangle a POST writes, in landscape coordinates (inclusive): `width` × `height` at `x`, `y`.
	 * Without x and y (apps before protocol 5) it must be the whole landscape.
	 */
	static bool BodyRect(const FJsonObject& Body, const FTarget& T, FIntRect& Out, FString& OutWhy)
	{
		double W = 0, H = 0, X = T.MinX, Y = T.MinY;
		Body.TryGetNumberField(TEXT("width"), W);
		Body.TryGetNumberField(TEXT("height"), H);
		const bool bPlaced = Body.TryGetNumberField(TEXT("x"), X) && Body.TryGetNumberField(TEXT("y"), Y);
		const int32 FullW = T.MaxX - T.MinX + 1, FullH = T.MaxY - T.MinY + 1;
		if (!bPlaced && (int32(W) != FullW || int32(H) != FullH))
		{
			OutWhy = FString::Printf(TEXT("The data does not match the landscape size (%d x %d). Pull the landscape again."), FullW, FullH);
			return false;
		}
		const int64 X0 = int64(X), Y0 = int64(Y), X1 = X0 + int64(W) - 1, Y1 = Y0 + int64(H) - 1;
		if (W < 1 || H < 1 || X0 < T.MinX || Y0 < T.MinY || X1 > T.MaxX || Y1 > T.MaxY)
		{
			OutWhy = TEXT("The data reaches outside the loaded landscape. A tile may have been unloaded: pull again.");
			return false;
		}
		Out = FIntRect(int32(X0), int32(Y0), int32(X1), int32(Y1));
		return true;
	}

	/** The level of a World Composition tile, if it is loaded into the world. */
	static ULevel* LoadedTileLevel(UWorld* World, const FName PackageName)
	{
		UPackage* Package = FindPackage(nullptr, *PackageName.ToString());
		UWorld* TileWorld = Package ? UWorld::FindWorldInPackage(Package) : nullptr;
		ULevel* Level = TileWorld ? TileWorld->PersistentLevel : nullptr;
		return Level && World->ContainsLevel(Level) ? Level : nullptr;
	}

	template <typename LevelsType>
	static void RefreshLevels(UWorld* World, void (UWorld::*Refresh)(const LevelsType&), const TArray<ULevelStreaming*>& Levels)
	{
		// The container UWorld::RefreshStreamingLevels takes differs between engine versions
		// (TArray<ULevelStreaming*> in stock UE5, FStreamingLevels in some branches), so it is deduced.
		LevelsType ToRefresh;
		for (ULevelStreaming* Level : Levels)
		{
			ToRefresh.Add(Level);
		}
		(World->*Refresh)(ToRefresh);
	}

	/**
	 * Loads or unloads World Composition tiles, with public engine calls only: a transient streaming
	 * level per tile, as the World Composition window makes them. The world places a tile at its
	 * position when the level is added to it. Nothing here is saved with the persistent level.
	 */
	static void SetTilesLoaded(UWorld* World, const TSet<FName>& Packages, bool bLoad)
	{
		UPackage* WorldPackage = World->GetOutermost();
		const bool bWasDirty = WorldPackage->IsDirty();
		if (bLoad)
		{
			TArray<ULevelStreaming*> Added;
			for (const FName& PackageName : Packages)
			{
				if (LoadedTileLevel(World, PackageName) || !FPackageName::DoesPackageExist(PackageName.ToString()))
				{
					continue;
				}
				ULevelStreamingDynamic* Streaming = NewObject<ULevelStreamingDynamic>(World, NAME_None, RF_Transient);
				Streaming->SetWorldAssetByPackageName(PackageName);
				Streaming->LevelTransform = FTransform::Identity;
				Streaming->SetShouldBeLoaded(true);
				Streaming->SetShouldBeVisible(true);
				World->AddStreamingLevel(Streaming);
				Added.Add(Streaming);
			}
			if (Added.Num() > 0)
			{
				RefreshLevels(World, &UWorld::RefreshStreamingLevels, Added); // blocks until they are loaded
				for (ULevelStreaming* Streaming : Added)
				{
					if (ULevel* Level = Streaming->GetLoadedLevel())
					{
						UEditorLevelUtils::SetLevelVisibility(Level, true, true, ELevelVisibilityDirtyMode::DontModify);
					}
					else
					{
						World->RemoveStreamingLevel(Streaming); // did not load: leave nothing behind
					}
				}
				World->BroadcastLevelsChanged();
			}
		}
		else
		{
			for (const FName& PackageName : Packages)
			{
				if (ULevel* Level = LoadedTileLevel(World, PackageName))
				{
					if (Level != World->PersistentLevel)
					{
						UEditorLevelUtils::RemoveLevelFromWorld(Level);
					}
				}
			}
		}
		WorldPackage->SetDirtyFlag(bWasDirty);
	}
}

using namespace HeightmapPainterLink;

// ------------------------------------------------------------------ lifecycle

void FHeightmapPainterLinkModule::StartupModule()
{
	ModifiedHandle = FCoreUObjectDelegates::OnObjectModified.AddRaw(this, &FHeightmapPainterLinkModule::OnObjectModified);
	ApplySettings();
}

void FHeightmapPainterLinkModule::ShutdownModule()
{
	FCoreUObjectDelegates::OnObjectModified.Remove(ModifiedHandle);
	Stop();
}

void FHeightmapPainterLinkModule::ApplySettings()
{
	const UHeightmapPainterLinkSettings* Settings = GetDefault<UHeightmapPainterLinkSettings>();
	if (!Settings->bEnabled)
	{
		Stop();
		return;
	}
	if (Router.IsValid() && Port == Settings->Port)
	{
		return;
	}
	Stop();
	Start(Settings->Port);
}

void FHeightmapPainterLinkModule::Stop()
{
	if (Router.IsValid())
	{
		for (const FHttpRouteHandle& Handle : Routes)
		{
			Router->UnbindRoute(Handle);
		}
	}
	Routes.Reset();
	Router.Reset();
	Blobs.Reset();
	Port = 0;
}

bool FHeightmapPainterLinkModule::IsAllowed(const FHttpServerRequest& Request, FString& OutWhy) const
{
	if (Request.PeerAddress.IsValid())
	{
		const FString Peer = Request.PeerAddress->ToString(false);
		if (!(Peer.StartsWith(TEXT("127.")) || Peer == TEXT("::1") || Peer.StartsWith(TEXT("::ffff:127."))))
		{
			OutWhy = TEXT("Only this computer can use the live link");
			return false;
		}
	}
	for (const TPair<FString, TArray<FString>>& Header : Request.Headers)
	{
		if (Header.Key.Equals(TEXT("Origin"), ESearchCase::IgnoreCase))
		{
			OutWhy = TEXT("Browser requests are not accepted; use the Heightmap Painter desktop app");
			return false;
		}
		if (Header.Key.Equals(TEXT("Host"), ESearchCase::IgnoreCase) && Header.Value.Num() > 0)
		{
			const FString Host = Header.Value[0];
			const FString Suffix = FString::Printf(TEXT(":%d"), Port);
			if (Host != TEXT("127.0.0.1") + Suffix && Host != TEXT("localhost") + Suffix && Host != TEXT("[::1]") + Suffix)
			{
				OutWhy = TEXT("Bad Host header");
				return false;
			}
		}
	}
	return true;
}

void FHeightmapPainterLinkModule::OnObjectModified(UObject* Object)
{
	if (!Object || Tracks.Num() == 0)
	{
		return;
	}
	ALandscapeProxy* Proxy = Cast<ALandscapeProxy>(Object);
	if (!Proxy)
	{
		Proxy = Object->GetTypedOuter<ALandscapeProxy>();
	}
	if (!Proxy)
	{
		return;
	}
	if (FTrack* Track = Tracks.Find(GuidId(Proxy->GetLandscapeGuid())))
	{
		Track->LastTouched = FPlatformTime::Seconds();
	}
}

TArray<FHeightmapPainterLinkModule::FTarget> FHeightmapPainterLinkModule::Landscapes() const
{
	// Every landscape with something loaded, by its guid: an ALandscape, or only the streaming
	// proxies of World Composition tiles whose ALandscape is in a tile that is not loaded.
	TArray<FTarget> Out;
	UWorld* World = EditorWorld();
	if (!World)
	{
		return Out;
	}
	for (const auto& Pair : ULandscapeInfoMap::GetLandscapeInfoMap(World).Map)
	{
		FTarget T;
		T.Info = Pair.Value;
		if (!T.Info || !T.Info->GetLandscapeExtent(T.MinX, T.MinY, T.MaxX, T.MaxY))
		{
			continue;
		}
		for (const auto& Component : T.Info->XYtoComponentMap)
		{
			ULandscapeComponent* Candidate = Component.Value;
			if (Candidate && Candidate->GetLandscapeProxy())
			{
				T.Component = Candidate;
				break;
			}
		}
		if (!T.Component)
		{
			continue;
		}
		T.Proxy = T.Component->GetLandscapeProxy();
		T.Actor = T.Info->LandscapeActor.Get();
		T.Id = GuidId(Pair.Key);
		Out.Add(T);
	}
	Out.Sort([](const FTarget& A, const FTarget& B) { return A.Label() < B.Label() || (A.Label() == B.Label() && A.Id < B.Id); });
	return Out;
}

FString FHeightmapPainterLinkModule::FTarget::Label() const
{
	return Actor ? Actor->GetActorLabel() : Proxy->GetActorLabel();
}

bool FHeightmapPainterLinkModule::FindLandscape(const FString* Id, FTarget& Out) const
{
	if (!Id)
	{
		return false;
	}
	for (const FTarget& T : Landscapes())
	{
		// apps before protocol 5 know a landscape by its actor path
		if (T.Id == *Id || (T.Actor && T.Actor->GetPathName() == *Id))
		{
			Out = T;
			return true;
		}
	}
	return false;
}

uint32 FHeightmapPainterLinkModule::HashHeights(const FTarget& T) const
{
	TArray<uint16> Data;
	Data.SetNumZeroed((T.MaxX - T.MinX + 1) * (T.MaxY - T.MinY + 1));
	ReadBaseHeights(T, T.MinX, T.MinY, T.MaxX, T.MaxY, Data.GetData());
	return FCrc::MemCrc32(Data.GetData(), Data.Num() * sizeof(uint16));
}

// ------------------------------------------------------------------ routes

void FHeightmapPainterLinkModule::Start(int32 InPort)
{
	// Listeners only bind once started; start them first so a busy port is reported here.
	FHttpServerModule::Get().StartAllListeners();
	Router = FHttpServerModule::Get().GetHttpRouter(InPort, /*bFailOnBindFailure*/ true);
	if (!Router.IsValid())
	{
		UE_LOG(LogHeightmapPainterLink, Error, TEXT("Could not serve on port %d"), InPort);
		Notify(FText::Format(LOCTEXT("PortFail", "Heightmap Painter Link could not use port {0}. Change it in Editor Preferences → Plugins."), InPort), true);
		return;
	}
	Port = InPort;

	// Wraps a handler with the access check and error handling.
	auto Bind = [this](const TCHAR* Path, EHttpServerRequestVerbs Verbs, TFunction<TUniquePtr<FHttpServerResponse>(const FHttpServerRequest&)> Handler)
	{
		FHttpRouteHandle Handle = Router->BindRoute(FHttpPath(Path), Verbs, HP_HANDLER([this, Handler](const FHttpServerRequest& Request, const FHttpResultCallback& OnComplete)
		{
			FString Why;
			if (!IsAllowed(Request, Why))
			{
				OnComplete(Text(Why, EHttpServerResponseCodes::Forbidden));
				return true;
			}
			OnComplete(Handler(Request));
			return true;
		}));
		if (Handle.IsValid())
		{
			Routes.Add(Handle);
		}
		else
		{
			UE_LOG(LogHeightmapPainterLink, Error, TEXT("Route %s is already in use on port %d"), Path, Port);
		}
	};

	Bind(TEXT("/hp/status"), EHttpServerRequestVerbs::VERB_GET, [this](const FHttpServerRequest&)
	{
		const double Now = FPlatformTime::Seconds();
		TArray<TSharedPtr<FJsonValue>> List;
		for (const FTarget& T : Landscapes())
		{
			// The revision moves only when the heights really change: re-hash after edits.
			FTrack& Track = Tracks.FindOrAdd(T.Id);
			// right after the app wrote its layer the merged heights are still settling: do not look yet
			if (Now - Track.LastWrite > 2.0 && (!Track.bHashed || Now - Track.LastTouched < 5.0))
			{
				const uint32 Hash = HashHeights(T);
				if (Track.bHashed && Hash != Track.Hash)
				{
					Track.Revision++;
				}
				Track.Hash = Hash;
				Track.bHashed = true;
			}

			const FVector Scale = T.Proxy->GetActorScale3D();
			TSharedRef<FJsonObject> ScaleJson = MakeShared<FJsonObject>();
			ScaleJson->SetNumberField(TEXT("x"), Scale.X);
			ScaleJson->SetNumberField(TEXT("y"), Scale.Y);
			ScaleJson->SetNumberField(TEXT("z"), Scale.Z);

			// Where the landscape lies in the world, counted in its own vertices: landscape coordinate
			// (0, 0) is at `origin`. Landscapes on the same grid (World Composition tiles) can be
			// stitched by the app from this.
			const FVector Location = T.Component->GetComponentLocation();
			const FIntPoint Base = T.Component->GetSectionBase();
			TSharedRef<FJsonObject> OriginJson = MakeShared<FJsonObject>();
			OriginJson->SetNumberField(TEXT("x"), Location.X / FMath::Max(FMath::Abs(Scale.X), 1e-3) - Base.X);
			OriginJson->SetNumberField(TEXT("y"), Location.Y / FMath::Max(FMath::Abs(Scale.Y), 1e-3) - Base.Y);
			TSharedRef<FJsonObject> MinJson = MakeShared<FJsonObject>();
			MinJson->SetNumberField(TEXT("x"), T.MinX);
			MinJson->SetNumberField(TEXT("y"), T.MinY);

			// One part per loaded proxy: the level (tile) it is in and the vertices it covers.
			TMap<ALandscapeProxy*, FIntRect> Rects;
			for (const auto& Pair : T.Info->XYtoComponentMap)
			{
				ULandscapeComponent* Component = Pair.Value;
				ALandscapeProxy* Proxy = Component ? Component->GetLandscapeProxy() : nullptr;
				if (!Proxy)
				{
					continue;
				}
				const FIntPoint Lo = Component->GetSectionBase();
				const FIntPoint Hi = Lo + FIntPoint(Component->ComponentSizeQuads, Component->ComponentSizeQuads);
				if (FIntRect* Rect = Rects.Find(Proxy))
				{
					Rect->Min.X = FMath::Min(Rect->Min.X, Lo.X);
					Rect->Min.Y = FMath::Min(Rect->Min.Y, Lo.Y);
					Rect->Max.X = FMath::Max(Rect->Max.X, Hi.X);
					Rect->Max.Y = FMath::Max(Rect->Max.Y, Hi.Y);
				}
				else
				{
					Rects.Add(Proxy, FIntRect(Lo, Hi));
				}
			}
			TArray<TSharedPtr<FJsonValue>> Parts;
			for (const TPair<ALandscapeProxy*, FIntRect>& Pair : Rects)
			{
				const ULevel* Level = Pair.Key->GetLevel();
				TSharedRef<FJsonObject> P = MakeShared<FJsonObject>();
				P->SetStringField(TEXT("tile"), Level ? Level->GetOutermost()->GetName() : FString());
				P->SetNumberField(TEXT("x"), Pair.Value.Min.X);
				P->SetNumberField(TEXT("y"), Pair.Value.Min.Y);
				P->SetNumberField(TEXT("w"), Pair.Value.Max.X - Pair.Value.Min.X + 1);
				P->SetNumberField(TEXT("h"), Pair.Value.Max.Y - Pair.Value.Min.Y + 1);
				Parts.Add(MakeShared<FJsonValueObject>(P));
			}

			TArray<FName> Names;
			TArray<ULandscapeLayerInfoObject*> Infos;
			PaintLayers(T.Info, Names, Infos);
			TArray<TSharedPtr<FJsonValue>> Layers;
			for (int32 i = 0; i < Names.Num(); i++)
			{
				TSharedRef<FJsonObject> L = MakeShared<FJsonObject>();
				L->SetStringField(TEXT("name"), Names[i].ToString());
				L->SetBoolField(TEXT("hasInfo"), Infos[i] != nullptr);
				Layers.Add(MakeShared<FJsonValueObject>(L));
			}
			TArray<TSharedPtr<FJsonValue>> EditLayers;
			for (int32 i = 0; HasEditLayers(T) && i < T.Actor->GetLayerCount(); i++)
			{
				EditLayers.Add(MakeShared<FJsonValueString>(T.Actor->GetLayer(i)->Name.ToString()));
			}

			TSharedRef<FJsonObject> L = MakeShared<FJsonObject>();
			L->SetStringField(TEXT("id"), T.Id);
			L->SetStringField(TEXT("actor"), T.Actor ? T.Actor->GetPathName() : FString());
			L->SetStringField(TEXT("label"), T.Label());
			L->SetNumberField(TEXT("width"), T.MaxX - T.MinX + 1);
			L->SetNumberField(TEXT("height"), T.MaxY - T.MinY + 1);
			L->SetObjectField(TEXT("scale"), ScaleJson);
			L->SetObjectField(TEXT("min"), MinJson);
			L->SetObjectField(TEXT("origin"), OriginJson);
			L->SetNumberField(TEXT("yaw"), T.Proxy->GetActorRotation().Yaw);
			L->SetNumberField(TEXT("locationZ"), Location.Z);
			L->SetArrayField(TEXT("parts"), Parts);
			L->SetArrayField(TEXT("layers"), Layers);
			L->SetArrayField(TEXT("editLayers"), EditLayers);
			L->SetBoolField(TEXT("canPushHeights"), HasEditLayers(T));
			L->SetNumberField(TEXT("revision"), Track.Revision);
			List.Add(MakeShared<FJsonValueObject>(L));
		}

		// World Composition: every tile of the world, loaded or not.
		TSharedRef<FJsonObject> WorldJson = MakeShared<FJsonObject>();
		TArray<TSharedPtr<FJsonValue>> Tiles;
		UWorld* World = EditorWorld();
		UWorldComposition* Composition = World ? World->WorldComposition : nullptr;
		if (Composition)
		{
			for (const FWorldCompositionTile& Tile : Composition->GetTilesList())
			{
				const FString Package = Tile.PackageName.ToString();
				const ULevel* Level = LoadedTileLevel(World, Tile.PackageName);
				TSharedRef<FJsonObject> J = MakeShared<FJsonObject>();
				J->SetStringField(TEXT("package"), Package);
				J->SetStringField(TEXT("name"), FPackageName::GetShortName(Package));
				J->SetStringField(TEXT("layer"), Tile.Info.Layer.Name);
				J->SetBoolField(TEXT("loaded"), Level != nullptr);
				J->SetBoolField(TEXT("dirty"), Level && Level->GetOutermost()->IsDirty());
				if (Tile.Info.Bounds.IsValid)
				{
					// the tile's bounds are relative to its position in the world; centimetres
					const FVector Position(Tile.Info.AbsolutePosition);
					const FVector Lo = Tile.Info.Bounds.Min + Position, Size = Tile.Info.Bounds.GetSize();
					TSharedRef<FJsonObject> B = MakeShared<FJsonObject>();
					B->SetNumberField(TEXT("x"), Lo.X);
					B->SetNumberField(TEXT("y"), Lo.Y);
					B->SetNumberField(TEXT("w"), Size.X);
					B->SetNumberField(TEXT("h"), Size.Y);
					J->SetObjectField(TEXT("bounds"), B);
				}
				Tiles.Add(MakeShared<FJsonValueObject>(J));
			}
		}
		WorldJson->SetBoolField(TEXT("composition"), Composition != nullptr);
		WorldJson->SetBoolField(TEXT("canLoadTiles"), Composition != nullptr);
		WorldJson->SetArrayField(TEXT("tiles"), Tiles);

		TSharedRef<FJsonObject> Root = MakeShared<FJsonObject>();
		Root->SetStringField(TEXT("plugin"), TEXT("HeightmapPainterLink"));
		Root->SetNumberField(TEXT("protocol"), Protocol);
		Root->SetStringField(TEXT("engine"), FEngineVersion::Current().ToString(EVersionComponent::Patch));
		Root->SetStringField(TEXT("project"), FApp::GetProjectName());
		Root->SetArrayField(TEXT("landscapes"), List);
		Root->SetObjectField(TEXT("world"), WorldJson);
		if (!bAnnounced)
		{
			bAnnounced = true;
			Notify(LOCTEXT("Connected", "Heightmap Painter connected"));
		}
		return Json(Root);
	});

	// Loads and unloads World Composition tiles.
	Bind(TEXT("/hp/tiles"), EHttpServerRequestVerbs::VERB_POST, [this](const FHttpServerRequest& Request)
	{
		UWorld* World = EditorWorld();
		UWorldComposition* Composition = World ? World->WorldComposition : nullptr;
		if (!Composition)
		{
			return Text(TEXT("The open level does not use World Composition"), EHttpServerResponseCodes::BadRequest);
		}
		const TSharedPtr<FJsonObject> Body = ParseBody(Request);
		if (!Body)
		{
			return Text(TEXT("Bad request body"), EHttpServerResponseCodes::BadRequest);
		}
		TSet<FName> Known;
		for (const FWorldCompositionTile& Tile : Composition->GetTilesList())
		{
			Known.Add(Tile.PackageName);
		}
		TArray<TSharedPtr<FJsonValue>> Skipped;
		auto Skip = [&Skipped](const FString& Package, const TCHAR* Why)
		{
			TSharedRef<FJsonObject> J = MakeShared<FJsonObject>();
			J->SetStringField(TEXT("package"), Package);
			J->SetStringField(TEXT("why"), Why);
			Skipped.Add(MakeShared<FJsonValueObject>(J));
		};
		// what is asked for and still to do; `bLoad` false: the tiles to unload
		auto Wanted = [&](const TCHAR* Field, bool bLoad)
		{
			TSet<FName> Out;
			const TArray<TSharedPtr<FJsonValue>>* Names = nullptr;
			if (!Body->TryGetArrayField(Field, Names))
			{
				return Out;
			}
			for (const TSharedPtr<FJsonValue>& Value : *Names)
			{
				const FString Package = Value->AsString();
				const FName Name(*Package);
				if (!Known.Contains(Name))
				{
					Skip(Package, TEXT("Not a tile of this world"));
					continue;
				}
				const ULevel* Level = LoadedTileLevel(World, Name);
				if (bLoad == (Level != nullptr))
				{
					continue; // already so
				}
				if (!bLoad && Level->GetOutermost()->IsDirty())
				{
					Skip(Package, TEXT("Has unsaved changes: save it in Unreal first"));
					continue;
				}
				Out.Add(Name);
			}
			return Out;
		};
		const TSet<FName> Load = Wanted(TEXT("load"), true), Unload = Wanted(TEXT("unload"), false);
		if (Load.Num() > 0)
		{
			SetTilesLoaded(World, Load, true);
		}
		if (Unload.Num() > 0)
		{
			SetTilesLoaded(World, Unload, false);
		}
		int32 Loaded = 0, Unloaded = 0;
		for (const FName& Name : Load)
		{
			if (LoadedTileLevel(World, Name))
			{
				Loaded++;
			}
			else
			{
				Skip(Name.ToString(), TEXT("Unreal did not load it"));
			}
		}
		for (const FName& Name : Unload)
		{
			if (!LoadedTileLevel(World, Name))
			{
				Unloaded++;
			}
			else
			{
				Skip(Name.ToString(), TEXT("Unreal did not unload it"));
			}
		}
		UE_LOG(LogHeightmapPainterLink, Log, TEXT("Tiles: loaded %d, unloaded %d, skipped %d"), Loaded, Unloaded, Skipped.Num());
		TSharedRef<FJsonObject> Root = MakeShared<FJsonObject>();
		Root->SetBoolField(TEXT("ok"), true);
		Root->SetNumberField(TEXT("loaded"), Loaded);
		Root->SetNumberField(TEXT("unloaded"), Unloaded);
		Root->SetArrayField(TEXT("skipped"), Skipped);
		return Json(Root);
	});

	Bind(TEXT("/hp/heights"), EHttpServerRequestVerbs::VERB_GET, [this](const FHttpServerRequest& Request)
	{
		FTarget T;
		if (!FindLandscape(Query(Request, TEXT("landscape")), T))
		{
			return Text(TEXT("No such landscape in the open level"), EHttpServerResponseCodes::NotFound);
		}
		FIntRect R;
		if (!QueryRect(Request, T, R))
		{
			return Text(TEXT("Bad rows"), EHttpServerResponseCodes::BadRequest);
		}
		TArray<uint16> Data;
		Data.SetNumZeroed((R.Max.X - R.Min.X + 1) * (R.Max.Y - R.Min.Y + 1));
		ReadBaseHeights(T, R.Min.X, R.Min.Y, R.Max.X, R.Max.Y, Data.GetData());
		TArray<uint8> Body;
		Body.SetNumUninitialized(Data.Num() * 2);
		for (int32 i = 0; i < Data.Num(); i++) // little-endian on the wire
		{
			Body[i * 2] = uint8(Data[i] & 0xff);
			Body[i * 2 + 1] = uint8(Data[i] >> 8);
		}
		return Bytes(MoveTemp(Body), TEXT("application/octet-stream"));
	});

	Bind(TEXT("/hp/heights/set"), EHttpServerRequestVerbs::VERB_POST, [this](const FHttpServerRequest& Request)
	{
		FTarget T;
		if (!FindLandscape(Query(Request, TEXT("landscape")), T))
		{
			return Text(TEXT("No such landscape in the open level"), EHttpServerResponseCodes::NotFound);
		}
		const TSharedPtr<FJsonObject> Body = ParseBody(Request);
		if (!Body)
		{
			return Text(TEXT("Bad request body"), EHttpServerResponseCodes::BadRequest);
		}
		FIntRect R;
		FString Why;
		if (!BodyRect(*Body, T, R, Why))
		{
			return Text(Why, EHttpServerResponseCodes::BadRequest);
		}
		const int32 W = R.Max.X - R.Min.X + 1, H = R.Max.Y - R.Min.Y + 1;
		if (!HasEditLayers(T))
		{
			return Text(TEXT("This landscape has no edit layers. Turn on \"Enable Edit Layers\" in the landscape's Details panel, so Heightmap Painter can keep its heights in a layer of its own."), EHttpServerResponseCodes::BadRequest);
		}
		ALandscape* Landscape = T.Actor;
		const FString BlobId = Body->GetStringField(TEXT("blob"));
		const TArray<uint8>* Blob = Blobs.Find(BlobId);
		if (!Blob || Blob->Num() != W * H * 2)
		{
			return Text(TEXT("Missing or wrong-sized upload"), EHttpServerResponseCodes::BadRequest);
		}

		// what the layer must add = the heights the app wants - the heights without the layer
		Landscape->ForceUpdateLayersContent();
		TArray<uint16> Data;
		Data.SetNumZeroed(W * H);
		ReadBaseHeights(T, R.Min.X, R.Min.Y, R.Max.X, R.Max.Y, Data.GetData());
		const uint8* Wanted = Blob->GetData();
		for (int32 i = 0; i < W * H; i++)
		{
			const int32 Target = int32(Wanted[i * 2]) | (int32(Wanted[i * 2 + 1]) << 8); // little-endian on the wire
			Data[i] = uint16(FMath::Clamp(32768 + Target - int32(Data[i]), 0, 65535));
		}

		bool bCreated = false;
		{
			FScopedTransaction Transaction(LOCTEXT("HeightsTx", "Heightmap Painter: heights"));
			int32 Index = Landscape->GetLayerIndex(AppLayerName);
			if (Index == INDEX_NONE)
			{
				Landscape->Modify();
				Index = Landscape->CreateLayer(AppLayerName);
				bCreated = true;
			}
			const FLandscapeLayer* Layer = Index == INDEX_NONE ? nullptr : Landscape->GetLayer(Index);
			if (!Layer)
			{
				return Text(TEXT("Could not create the \"Heightmap Painter\" edit layer"), EHttpServerResponseCodes::ServerError);
			}
			FScopedSetLandscapeEditingLayer Scope(Landscape, Layer->Guid, [Landscape]
			{
				Landscape->RequestLayersContentUpdateForceAll(ELandscapeLayerUpdateMode::Update_Heightmap_All);
			});
			FLandscapeEditDataInterface Edit(T.Info);
			Edit.SetHeightData(R.Min.X, R.Min.Y, R.Max.X, R.Max.Y, Data.GetData(), 0, false);
			Edit.Flush();
		}
		Landscape->ForceUpdateLayersContent();
		Blobs.Remove(BlobId);
		Tracks.FindOrAdd(T.Id).LastWrite = FPlatformTime::Seconds();

		UE_LOG(LogHeightmapPainterLink, Log, TEXT("Wrote heights (%d x %d) to edit layer \"%s\" on %s"), W, H, *AppLayerName.ToString(), *T.Label());
		Notify(FText::Format(LOCTEXT("HeightsDone", "Heightmap Painter: updated the heights of {0}"), FText::FromString(T.Label())));
		TSharedRef<FJsonObject> Root = MakeShared<FJsonObject>();
		Root->SetBoolField(TEXT("ok"), true);
		Root->SetStringField(TEXT("editLayer"), AppLayerName.ToString());
		Root->SetBoolField(TEXT("created"), bCreated);
		return Json(Root);
	});

	// Biome volumes: any actor tagged "Biome" or "Biome:<name>". Its bounding box, as it lies on the
	// landscape, is the biome's footprint. A tag "BiomeShape:Ellipse" makes the footprint an ellipse.
	Bind(TEXT("/hp/volumes"), EHttpServerRequestVerbs::VERB_GET, [this](const FHttpServerRequest& Request)
	{
		FTarget T;
		if (!FindLandscape(Query(Request, TEXT("landscape")), T))
		{
			return Text(TEXT("No such landscape in the open level"), EHttpServerResponseCodes::NotFound);
		}
		// a component's own space counts in quads from its section base, which is what the app's texels are
		const FTransform ToComponent = T.Component->GetComponentTransform();
		const FIntPoint Base = T.Component->GetSectionBase();
		const FVector LandscapeScale = T.Proxy->GetActorScale3D().GetAbs();
		const double LandscapeYaw = T.Proxy->GetActorRotation().Yaw;

		TArray<TSharedPtr<FJsonValue>> List;
		for (TActorIterator<AActor> It(T.Proxy->GetWorld()); It; ++It)
		{
			AActor* Actor = *It;
			FString Biome;
			bool bIsBiome = false, bEllipse = false;
			for (const FName& Tag : Actor->Tags)
			{
				const FString Name = Tag.ToString();
				if (Name.StartsWith(TEXT("BiomeShape:"), ESearchCase::IgnoreCase))
				{
					bEllipse = Name.Mid(11).TrimStartAndEnd().Equals(TEXT("Ellipse"), ESearchCase::IgnoreCase);
				}
				else if (Name.Equals(TEXT("Biome"), ESearchCase::IgnoreCase))
				{
					bIsBiome = true;
				}
				else if (Name.StartsWith(TEXT("Biome:"), ESearchCase::IgnoreCase))
				{
					bIsBiome = true;
					Biome = Name.Mid(6).TrimStartAndEnd();
				}
			}
			if (!bIsBiome)
			{
				continue;
			}
			const FBox Local = LocalBounds(Actor);
			if (!Local.IsValid)
			{
				continue;
			}
			const FVector CentreWorld = Actor->GetActorTransform().TransformPosition(Local.GetCenter());
			const FVector Half = Local.GetExtent() * Actor->GetActorScale3D().GetAbs();
			const FVector Centre = ToComponent.InverseTransformPosition(CentreWorld);

			TSharedRef<FJsonObject> V = MakeShared<FJsonObject>();
			V->SetStringField(TEXT("id"), Actor->GetPathName());
			V->SetStringField(TEXT("label"), Actor->GetActorLabel());
			V->SetStringField(TEXT("biome"), Biome.IsEmpty() ? Actor->GetActorLabel() : Biome);
			V->SetStringField(TEXT("shape"), bEllipse ? TEXT("ellipse") : TEXT("rect"));
			V->SetNumberField(TEXT("x"), Centre.X + Base.X - T.MinX);
			V->SetNumberField(TEXT("y"), Centre.Y + Base.Y - T.MinY);
			V->SetNumberField(TEXT("hx"), Half.X / FMath::Max(LandscapeScale.X, 1e-3));
			V->SetNumberField(TEXT("hy"), Half.Y / FMath::Max(LandscapeScale.Y, 1e-3));
			V->SetNumberField(TEXT("yaw"), Actor->GetActorRotation().Yaw - LandscapeYaw);
			List.Add(MakeShared<FJsonValueObject>(V));
		}
		TSharedRef<FJsonObject> Root = MakeShared<FJsonObject>();
		Root->SetArrayField(TEXT("volumes"), List);
		return Json(Root);
	});

	Bind(TEXT("/hp/layer"), EHttpServerRequestVerbs::VERB_GET, [this](const FHttpServerRequest& Request)
	{
		const FString* LayerName = Query(Request, TEXT("layer"));
		FTarget T;
		if (!FindLandscape(Query(Request, TEXT("landscape")), T))
		{
			return Text(TEXT("No such landscape in the open level"), EHttpServerResponseCodes::NotFound);
		}
		TArray<FName> Names;
		TArray<ULandscapeLayerInfoObject*> Infos;
		PaintLayers(T.Info, Names, Infos);
		const int32 Index = LayerName ? Names.IndexOfByKey(FName(**LayerName)) : INDEX_NONE;
		if (Index == INDEX_NONE)
		{
			return Text(TEXT("No such paint layer on the landscape"), EHttpServerResponseCodes::NotFound);
		}
		FIntRect R;
		if (!QueryRect(Request, T, R))
		{
			return Text(TEXT("Bad rows"), EHttpServerResponseCodes::BadRequest);
		}
		TArray<uint8> Body;
		Body.SetNumZeroed((R.Max.X - R.Min.X + 1) * (R.Max.Y - R.Min.Y + 1));
		if (Infos[Index]) // a layer without a layer info has never been painted: all zero
		{
			ReadWeights(T, Infos[Index], R.Min.X, R.Min.Y, R.Max.X, R.Max.Y, Body.GetData());
		}
		return Bytes(MoveTemp(Body), TEXT("application/octet-stream"));
	});

	Bind(TEXT("/hp/blob"), EHttpServerRequestVerbs::VERB_POST, [this](const FHttpServerRequest& Request)
	{
		const FString* Id = Query(Request, TEXT("id"));
		int64 Offset = 0, Total = 0;
		if (!Id || !ValidBlobId(*Id) || !QueryInt(Request, TEXT("offset"), Offset) || !QueryInt(Request, TEXT("total"), Total) || Total < 0 || Total > MaxBlobBytes || Offset < 0)
		{
			return Text(TEXT("Bad upload"), EHttpServerResponseCodes::BadRequest);
		}
		if (Offset == 0)
		{
			if (Blobs.Num() >= MaxBlobs)
			{
				Blobs.Reset(); // abandoned uploads
			}
			TArray<uint8>& New = Blobs.Add(*Id);
			New.SetNumUninitialized(int32(Total));
		}
		TArray<uint8>* Blob = Blobs.Find(*Id);
		if (!Blob || Blob->Num() != Total || Offset + Request.Body.Num() > Total)
		{
			return Text(TEXT("Bad upload chunk"), EHttpServerResponseCodes::BadRequest);
		}
		if (Request.Body.Num() > 0)
		{
			FMemory::Memcpy(Blob->GetData() + Offset, Request.Body.GetData(), Request.Body.Num());
		}
		TSharedRef<FJsonObject> Root = MakeShared<FJsonObject>();
		Root->SetBoolField(TEXT("ok"), true);
		return Json(Root);
	});

	Bind(TEXT("/hp/weights"), EHttpServerRequestVerbs::VERB_POST, [this](const FHttpServerRequest& Request)
	{
		FTarget T;
		if (!FindLandscape(Query(Request, TEXT("landscape")), T))
		{
			return Text(TEXT("No such landscape in the open level"), EHttpServerResponseCodes::NotFound);
		}
		const TSharedPtr<FJsonObject> Body = ParseBody(Request);
		if (!Body)
		{
			return Text(TEXT("Bad request body"), EHttpServerResponseCodes::BadRequest);
		}
		FIntRect R;
		FString Why;
		if (!BodyRect(*Body, T, R, Why))
		{
			return Text(Why, EHttpServerResponseCodes::BadRequest);
		}
		const int32 W = R.Max.X - R.Min.X + 1, H = R.Max.Y - R.Min.Y + 1;
		const int32 MinX = R.Min.X, MinY = R.Min.Y, MaxX = R.Max.X, MaxY = R.Max.Y;
		ULandscapeInfo* Info = T.Info;
		ALandscape* Landscape = T.Actor;
		TArray<FName> Names;
		TArray<ULandscapeLayerInfoObject*> Infos;
		PaintLayers(Info, Names, Infos);

		// resolve everything before touching the landscape
		struct FWrite { ULandscapeLayerInfoObject* Layer; const TArray<uint8>* Data; FString Blob; };
		TArray<FWrite> Writes;
		const TArray<TSharedPtr<FJsonValue>>* Layers = nullptr;
		Body->TryGetArrayField(TEXT("layers"), Layers);
		for (const TSharedPtr<FJsonValue>& Value : Layers ? *Layers : TArray<TSharedPtr<FJsonValue>>())
		{
			const TSharedPtr<FJsonObject>* Object = nullptr;
			if (!Value->TryGetObject(Object))
			{
				continue;
			}
			const FString Name = (*Object)->GetStringField(TEXT("name"));
			const FString BlobId = (*Object)->GetStringField(TEXT("blob"));
			const int32 Index = Names.IndexOfByKey(FName(*Name));
			if (Index == INDEX_NONE || !Infos[Index])
			{
				return Text(FString::Printf(TEXT("Paint layer \"%s\" has no layer info. Create one in Landscape mode → Paint first."), *Name), EHttpServerResponseCodes::BadRequest);
			}
			const TArray<uint8>* Data = Blobs.Find(BlobId);
			if (!Data || Data->Num() != W * H)
			{
				return Text(TEXT("Missing or wrong-sized upload"), EHttpServerResponseCodes::BadRequest);
			}
			Writes.Add({ Infos[Index], Data, BlobId });
		}
		const bool bClearOthers = Body->HasField(TEXT("clearOthers")) && Body->GetBoolField(TEXT("clearOthers"));

		FString EditLayerName;
		{
			FScopedTransaction Transaction(LOCTEXT("WeightsTx", "Heightmap Painter: paint layers"));
			TUniquePtr<FScopedSetLandscapeEditingLayer> Scope;
			if (HasEditLayers(T))
			{
				// write into the edit layer selected in Landscape mode, or the first one
				FGuid Target = Landscape->GetEditingLayer();
				if (!Target.IsValid() && Landscape->GetLayerCount() > 0)
				{
					Target = Landscape->GetLayer(0)->Guid;
				}
				if (const FLandscapeLayer* EditLayer = Landscape->GetLayer(Target))
				{
					EditLayerName = EditLayer->Name.ToString();
				}
				Scope = MakeUnique<FScopedSetLandscapeEditingLayer>(Landscape, Target, [Landscape]
				{
					Landscape->RequestLayersContentUpdateForceAll(ELandscapeLayerUpdateMode::Update_Weightmap_All);
				});
			}
			FLandscapeEditDataInterface Edit(Info);
			TSet<ULandscapeLayerInfoObject*> Written;
			for (const FWrite& Write : Writes)
			{
				Edit.SetAlphaData(Write.Layer, MinX, MinY, MaxX, MaxY, Write.Data->GetData(), 0, ELandscapeLayerPaintingRestriction::None, false, false);
				Written.Add(Write.Layer);
			}
			if (bClearOthers && Writes.Num() > 0)
			{
				TArray<uint8> Zero;
				Zero.SetNumZeroed(W * H);
				for (ULandscapeLayerInfoObject* Layer : Infos)
				{
					if (Layer && !Written.Contains(Layer))
					{
						Edit.SetAlphaData(Layer, MinX, MinY, MaxX, MaxY, Zero.GetData(), 0, ELandscapeLayerPaintingRestriction::None, false, false);
					}
				}
			}
			Edit.Flush();
		}
		for (const FWrite& Write : Writes)
		{
			Blobs.Remove(Write.Blob);
		}
		UE_LOG(LogHeightmapPainterLink, Log, TEXT("Wrote %d paint layers to %s (edit layer %s)"), Writes.Num(), *T.Label(), *EditLayerName);
		Notify(FText::Format(LOCTEXT("WeightsDone", "Heightmap Painter: updated {0} paint layers on {1}"), Writes.Num(), FText::FromString(T.Label())));
		TSharedRef<FJsonObject> Root = MakeShared<FJsonObject>();
		Root->SetBoolField(TEXT("ok"), true);
		Root->SetNumberField(TEXT("layers"), Writes.Num());
		Root->SetStringField(TEXT("editLayer"), EditLayerName);
		return Json(Root);
	});

	Bind(TEXT("/hp/texture"), EHttpServerRequestVerbs::VERB_POST, [this](const FHttpServerRequest& Request)
	{
		const TSharedPtr<FJsonObject> Body = ParseBody(Request);
		if (!Body)
		{
			return Text(TEXT("Bad request body"), EHttpServerResponseCodes::BadRequest);
		}
		const FString PackageName = Body->GetStringField(TEXT("path"));
		const int32 W = int32(Body->GetNumberField(TEXT("width"))), H = int32(Body->GetNumberField(TEXT("height")));
		const bool bSRGB = Body->GetBoolField(TEXT("srgb"));
		// an index map: its values must arrive in the material as they are
		bool bExact = false;
		Body->TryGetBoolField(TEXT("exact"), bExact);
		const FString BlobId = Body->GetStringField(TEXT("blob"));
		if (!PackageName.StartsWith(TEXT("/Game/HeightmapPainter/")) || !FPackageName::IsValidLongPackageName(PackageName))
		{
			return Text(TEXT("Textures can only be written under /Game/HeightmapPainter/"), EHttpServerResponseCodes::BadRequest);
		}
		const TArray<uint8>* Data = Blobs.Find(BlobId);
		if (W <= 0 || H <= 0 || W > 16384 || H > 16384 || !Data || Data->Num() != W * H * 4)
		{
			return Text(TEXT("Missing or wrong-sized upload"), EHttpServerResponseCodes::BadRequest);
		}
		TArray<uint8> Bgra;
		Bgra.SetNumUninitialized(W * H * 4);
		for (int32 i = 0; i < W * H; i++)
		{
			Bgra[i * 4] = (*Data)[i * 4 + 2];
			Bgra[i * 4 + 1] = (*Data)[i * 4 + 1];
			Bgra[i * 4 + 2] = (*Data)[i * 4];
			Bgra[i * 4 + 3] = (*Data)[i * 4 + 3];
		}
		Blobs.Remove(BlobId);

		const FString AssetName = FPackageName::GetLongPackageAssetName(PackageName);
		FScopedTransaction Transaction(LOCTEXT("TextureTx", "Heightmap Painter: texture"));
		UTexture2D* Texture = LoadObject<UTexture2D>(nullptr, *(PackageName + TEXT(".") + AssetName), nullptr, LOAD_NoWarn | LOAD_Quiet);
		const bool bNew = Texture == nullptr;
		if (bNew)
		{
			UPackage* Package = CreatePackage(*PackageName);
			Texture = NewObject<UTexture2D>(Package, *AssetName, RF_Public | RF_Standalone | RF_Transactional);
		}
		else
		{
			Texture->Modify();
		}
		Texture->Source.Init(W, H, 1, 1, TSF_BGRA8, Bgra.GetData());
		Texture->SRGB = bSRGB;
		Texture->CompressionSettings = bExact ? TC_VectorDisplacementmap : bSRGB ? TC_Default : TC_Masks; // TC_VectorDisplacementmap: uncompressed 8-bit
		Texture->Filter = bExact ? TF_Nearest : TF_Default;
		Texture->AddressX = TA_Clamp;
		Texture->AddressY = TA_Clamp;
		// landscape-sized textures (2^n·k + 1) are not powers of two and cannot have mips
		const bool bPow2 = FMath::IsPowerOfTwo(W) && FMath::IsPowerOfTwo(H);
		Texture->MipGenSettings = bPow2 && !bExact ? TMGS_FromTextureGroup : TMGS_NoMipmaps; // a mip would average indices
		Texture->PostEditChange();
		if (bNew)
		{
			FAssetRegistryModule::AssetCreated(Texture);
		}
		Texture->MarkPackageDirty();
		UE_LOG(LogHeightmapPainterLink, Log, TEXT("%s texture %s (%d x %d)"), bNew ? TEXT("Created") : TEXT("Updated"), *PackageName, W, H);
		TSharedRef<FJsonObject> Root = MakeShared<FJsonObject>();
		Root->SetBoolField(TEXT("ok"), true);
		Root->SetStringField(TEXT("path"), PackageName);
		return Json(Root);
	});

	UE_LOG(LogHeightmapPainterLink, Log, TEXT("Heightmap Painter Link on 127.0.0.1:%d"), Port);
}

#if WITH_EDITOR
void UHeightmapPainterLinkSettings::PostEditChangeProperty(FPropertyChangedEvent& Event)
{
	Super::PostEditChangeProperty(Event);
	if (FHeightmapPainterLinkModule* Module = FModuleManager::GetModulePtr<FHeightmapPainterLinkModule>("HeightmapPainterLink"))
	{
		Module->ApplySettings();
	}
}
#endif

#undef LOCTEXT_NAMESPACE

IMPLEMENT_MODULE(FHeightmapPainterLinkModule, HeightmapPainterLink)
