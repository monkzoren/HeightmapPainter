using System.IO;
using UnrealBuildTool;

public class HeightmapPainterLink : ModuleRules
{
	public HeightmapPainterLink(ReadOnlyTargetRules Target) : base(Target)
	{
		PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;
		PrivateDependencyModuleNames.AddRange(new string[]
		{
			"Core",
			"CoreUObject",
			"Engine",
			"UnrealEd",
			"Landscape",
			"Foliage", // LandscapeEdit.h includes InstancedFoliageActor.h
			"HTTPServer",
			"Sockets",
			"Json",
			"AssetRegistry",
			"DeveloperSettings",
			"Slate",
			"SlateCore",
			"InputCore",
		});

		// Loading and unloading World Composition tiles goes through the World Browser's level model,
		// the one behind the World Composition window. Its header is private to that engine module,
		// so it is used only where the engine ships it. Set this to false if the plugin does not
		// build because of LevelCollectionModel.h: tiles are then loaded by hand in Unreal, and
		// everything else works the same.
		bool bUseWorldBrowser = true;
		string WorldBrowserPrivate = Path.Combine(EngineDirectory, "Source", "Editor", "WorldBrowser", "Private");
		if (bUseWorldBrowser && File.Exists(Path.Combine(WorldBrowserPrivate, "LevelCollectionModel.h")))
		{
			PrivateDependencyModuleNames.Add("WorldBrowser");
			PrivateIncludePaths.Add(WorldBrowserPrivate);
			PrivateDefinitions.Add("HP_WITH_WORLD_BROWSER=1");
		}
		else
		{
			PrivateDefinitions.Add("HP_WITH_WORLD_BROWSER=0");
		}
	}
}
